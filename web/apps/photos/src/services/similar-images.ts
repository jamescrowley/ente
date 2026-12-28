import { ensureLocalUser } from "ente-accounts/services/user";
import { lowercaseExtension } from "ente-base/file-name";
import type {
    SimilarImagesCandidate,
    SimilarImagesTier,
} from "ente-base/types/ipc";
import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import {
    fileCameraMake,
    fileCameraModel,
    fileCreationPhotoDate,
    fileCreationTime,
    fileFileName,
    fileLocation,
} from "ente-media/file-metadata";
import { FileType } from "ente-media/file-type";
import {
    isHiddenCollection,
    savedAllCollections,
} from "ente-new/photos/services/collection";
import { scanSimilarImages } from "ente-new/photos/services/ml";
import type { SimilarImagesProgress } from "ente-new/photos/services/ml/similar-images";
import { savedCollectionFiles } from "ente-new/photos/services/photos-fdb";
import { savedTrashItemFileIDs } from "ente-new/photos/services/trash";

export interface SimilarImageItem {
    file: EnteFile;
    collectionIDs: number[];
    trashSourceCollectionID: number | undefined;
    isFavorite: boolean;
    size: number | undefined;
}

export interface SimilarImageGroup {
    id: number;
    tier: SimilarImagesTier;
    furthestDistance: number;
    items: SimilarImageItem[];
    totalSize: number;
    newest: number;
}

export type SimilarImagesSort = "size" | "newest" | "count";

export type SimilarImagesKeeper = "favorite" | "size" | "metadata";

export interface SimilarImagesResult {
    formats: string[];
    groups: SimilarImageGroup[];
    eligible: number;
    checked: number;
    stale: boolean;
}

/** Collect memberships before filtering out any files that occur in hidden albums. */
export const similarImagesSnapshot = (
    userID: number,
    collections: Collection[],
    files: EnteFile[],
    trashIDs: Set<number>,
): Map<number, SimilarImageItem> => {
    const collectionByID = new Map(
        collections.map((collection) => [collection.id, collection]),
    );
    const hiddenCollections = new Set(
        collections
            .filter((collection) => isHiddenCollection(collection, userID))
            .map(({ id }) => id),
    );
    const hiddenFileIDs = new Set(
        files
            .filter(({ collectionID }) => hiddenCollections.has(collectionID))
            .map(({ id }) => id),
    );
    const byFile = new Map<number, SimilarImageItem>();
    for (const file of files) {
        if (
            file.ownerID !== userID ||
            hiddenFileIDs.has(file.id) ||
            trashIDs.has(file.id) ||
            (file.metadata.fileType !== FileType.image &&
                file.metadata.fileType !== FileType.livePhoto)
        )
            continue;
        let item = byFile.get(file.id);
        if (!item) {
            item = {
                file,
                collectionIDs: [],
                trashSourceCollectionID: undefined,
                isFavorite: false,
                size: file.info?.fileSize,
            };
            byFile.set(file.id, item);
        }
        if (!item.collectionIDs.includes(file.collectionID))
            item.collectionIDs.push(file.collectionID);
        const collection = collectionByID.get(file.collectionID);
        if (collection?.owner.id === userID) {
            if (
                item.trashSourceCollectionID === undefined ||
                file.collectionID < item.trashSourceCollectionID
            ) {
                item.file = file;
                item.trashSourceCollectionID = file.collectionID;
            }
            if (collection.type === "favorites") item.isFavorite = true;
        }
        item.size ??= file.info?.fileSize;
    }
    for (const [id, item] of byFile) {
        item.collectionIDs.sort((a, b) => a - b);
        if (!item.collectionIDs.some((id) => collectionByID.has(id))) {
            byFile.delete(id);
        } else if (item.collectionIDs.some((id) => !collectionByID.has(id))) {
            item.trashSourceCollectionID = undefined;
        }
    }
    return byFile;
};

// Use the original filename so a display-name edit cannot change the format.
const imageFormat = (file: EnteFile) => {
    const ext = lowercaseExtension(file.metadata.title);
    return ext === "jpeg" ? "jpg" : ext;
};

export const findSimilarImages = async (
    onProgress: (progress: SimilarImagesProgress) => void,
    signal: AbortSignal,
    format = "all",
): Promise<SimilarImagesResult> => {
    const userID = ensureLocalUser().id;
    const [collections, files, trashIDs] = await Promise.all([
        savedAllCollections(),
        savedCollectionFiles(),
        savedTrashItemFileIDs(),
    ]);
    signal.throwIfAborted();
    const byFile = similarImagesSnapshot(userID, collections, files, trashIDs);
    const formats = new Set<string>();
    const candidates: SimilarImagesCandidate[] = [];
    for (const { file } of byFile.values()) {
        const ext = imageFormat(file);
        if (ext) formats.add(ext);
        if (
            format !== "all" &&
            (!ext || (format !== "same" && format !== "ext:" + ext))
        )
            continue;
        candidates.push({
            fileId: file.id,
            createdAtMicros: fileCreationTime(file),
            ...(format === "same" ? { partition: ext } : {}),
        });
    }
    candidates.sort((a, b) => b.fileId - a.fileId);
    const result = await scanSimilarImages(candidates, onProgress, signal);
    signal.throwIfAborted();
    const groups = result.groups.map(({ fileIds, tier, furthestDistance }) => {
        const items = fileIds.map((id) => byFile.get(id)!);
        items.sort(compareSimilarImageItems);
        return {
            id: fileIds[fileIds.length - 1]!,
            tier,
            furthestDistance,
            items,
            totalSize: items.reduce((sum, item) => sum + (item.size ?? 0), 0),
            newest: Math.max(
                ...items.map(({ file }) => fileCreationTime(file)),
            ),
        };
    });
    return {
        formats: [...formats].sort(),
        groups,
        eligible: candidates.length,
        checked: result.checked,
        stale: result.stale,
    };
};

// creationTime alone can come from the filename or filesystem.
export const recordedPhotoDate = (file: EnteFile) => {
    const data = file.pubMagicMetadata?.data;
    if (!data?.dateTime && data?.editedTime === undefined) return undefined;
    const date = fileCreationPhotoDate(file);
    return Number.isFinite(date.getTime()) ? date : undefined;
};

const metadataRank = (file: EnteFile) => {
    if (recordedPhotoDate(file)) return 2;
    return fileCameraMake(file) || fileCameraModel(file) || fileLocation(file)
        ? 1
        : 0;
};

export const compareSimilarImageItems = (
    a: SimilarImageItem,
    b: SimilarImageItem,
    keeper: SimilarImagesKeeper = "favorite",
) =>
    (keeper === "metadata" ? metadataRank(b.file) - metadataRank(a.file) : 0) ||
    (keeper === "size" ? 0 : Number(b.isFavorite) - Number(a.isFavorite)) ||
    (b.size ?? 0) - (a.size ?? 0) ||
    fileFileName(a.file).localeCompare(fileFileName(b.file)) ||
    a.file.id - b.file.id;

export const orderSimilarImageItems = (
    groups: SimilarImageGroup[],
    keeper: SimilarImagesKeeper,
) =>
    keeper === "favorite"
        ? groups
        : groups.map((group) => ({
              ...group,
              items: [...group.items].sort((a, b) =>
                  compareSimilarImageItems(a, b, keeper),
              ),
          }));

export const sortSimilarImageGroups = (
    groups: SimilarImageGroup[],
    sort: SimilarImagesSort,
) =>
    [...groups].sort((a, b) => {
        const difference =
            sort === "size"
                ? b.totalSize - a.totalSize
                : sort === "newest"
                  ? b.newest - a.newest
                  : b.items.length - a.items.length;
        return difference || b.newest - a.newest || a.id - b.id;
    });

export const suggestedSimilarImageSelection = (
    groups: SimilarImageGroup[],
    overrides: ReadonlyMap<number, Set<number>> = new Map(),
) =>
    new Set(
        groups.flatMap(({ id, items }) =>
            overrides.has(id)
                ? [...overrides.get(id)!]
                : items
                      .slice(1)
                      .filter(
                          (item) =>
                              !item.isFavorite &&
                              item.trashSourceCollectionID !== undefined,
                      )
                      .map(({ file }) => file.id),
        ),
    );

export const toggleSimilarImageSelection = (
    selected: Set<number>,
    group: SimilarImageGroup,
    fileID: number,
) => {
    const next = new Set(selected);
    if (next.delete(fileID)) return next;
    if (
        group.items.some(
            (item) =>
                item.file.id === fileID &&
                item.trashSourceCollectionID !== undefined,
        ) &&
        group.items.some(
            ({ file }) => file.id !== fileID && !selected.has(file.id),
        )
    ) {
        next.add(fileID);
    }
    return next;
};

export const similarImageSelectionSummary = (
    groups: SimilarImageGroup[],
    selected: Set<number>,
) => {
    let count = 0;
    let size = 0;
    for (const { items } of groups) {
        for (const item of items) {
            if (selected.has(item.file.id)) {
                count++;
                size += item.size ?? 0;
            }
        }
    }
    return { count, size };
};
