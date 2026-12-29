import { ensureLocalUser } from "ente-accounts/services/user";
import { lowercaseExtension } from "ente-base/file-name";
import type { Location } from "ente-base/types";
import type {
    SimilarImagesCandidate,
    SimilarImagesTier,
} from "ente-base/types/ipc";
import { iosExportUTCMilliseconds } from "ente-gallery/services/upload/date";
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
import type { Person } from "ente-new/photos/services/ml/people";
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
    reviewReasons?: ReviewReason[];
    missingOffset?: boolean;
    dateSpanMs?: number;
    locatedCount?: number;
    missingPeople?: MissingPeople[];
    downsizedIDs?: ReadonlySet<number>;
}

interface MissingPeople {
    fileID: number;
    fileName: string;
    names: string[];
}

export const reviewReasons = [
    "bracket",
    "aspect",
    "conflict",
    "date",
    "location",
    "caption",
    "live",
    "edited_name",
    "edited_date",
    "offset",
    "camera",
    "people",
] as const;
type ReviewReason = (typeof reviewReasons)[number];

export const reviewFilters = [
    "all",
    "review",
    "unflagged",
    ...reviewReasons,
] as const;
export type ReviewFilter = (typeof reviewFilters)[number];

export const isReviewWarning = (filter: ReviewFilter) =>
    filter !== "all" && filter !== "review" && filter !== "unflagged";

export const applicableReviewFilters = (
    group: SimilarImageGroup,
    onlyWarning = false,
): ReviewFilter[] =>
    group.reviewReasons?.length
        ? [
              "all",
              "review",
              ...(onlyWarning && group.reviewReasons.length > 1
                  ? []
                  : group.reviewReasons),
          ]
        : ["all", "unflagged"];

export const matchesReviewFilter = (
    group: SimilarImageGroup,
    filter: ReviewFilter,
    onlyWarning = false,
) => applicableReviewFilters(group, onlyWarning).includes(filter);

type NamedPeopleByFile = ReadonlyMap<number, { id: string; name: string }[]>;

export const namedPeopleByFile = (
    people: Pick<Person, "id" | "name" | "fileIDs">[],
) => {
    const byFile = new Map<number, { id: string; name: string }[]>();
    for (const person of people) {
        const name = person.name?.trim();
        if (!name) continue;
        const assignment = { id: person.id, name };
        for (const id of person.fileIDs) {
            const assignments = byFile.get(id) ?? [];
            assignments.push(assignment);
            byFile.set(id, assignments);
        }
    }
    return byFile;
};

const motionHash = (file: EnteFile) => {
    const { hash, videoHash } = file.metadata;
    return hash?.split(":")[1] || videoHash;
};

const canSuggestRemoval = (item: SimilarImageItem) =>
    !item.isFavorite && item.trashSourceCollectionID !== undefined;

interface RankedItem {
    item: SimilarImageItem;
    pixels: number;
    jpeg: boolean;
    date: number;
    evidence: number;
}

export type SimilarImagesSort = "size" | "newest" | "count";

export type SimilarImagesKeeper = "favorite" | "size" | "best";

export interface SimilarImagesResult {
    formats: string[];
    groups: SimilarImageGroup[];
    eligible: number;
    checked: number;
    stale: boolean;
}

interface ReviewLibrary {
    userID: number | undefined;
    collectionFiles: EnteFile[];
    reviewableIDs: Set<number>;
    favoriteFileIDs: Set<number>;
}

// Background pulls can rebuild the gallery with identical file records.
// Only changes to eligible files, memberships or favorites invalidate choices.
export const sameReviewLibrary = (
    before: ReviewLibrary,
    after: ReviewLibrary,
) => {
    if (before === after) return true;
    if (
        before.userID !== after.userID ||
        before.reviewableIDs.size !== after.reviewableIDs.size
    )
        return false;
    for (const id of before.reviewableIDs) {
        if (
            !after.reviewableIDs.has(id) ||
            before.favoriteFileIDs.has(id) !== after.favoriteFileIDs.has(id)
        )
            return false;
    }
    if (before.collectionFiles === after.collectionFiles) return true;
    const memberships = new Map<string, number>();
    for (const file of before.collectionFiles) {
        if (before.reviewableIDs.has(file.id))
            memberships.set(
                `${file.id}:${file.collectionID}`,
                file.updationTime,
            );
    }
    for (const file of after.collectionFiles) {
        if (!after.reviewableIDs.has(file.id)) continue;
        const key = `${file.id}:${file.collectionID}`;
        if (
            memberships.get(key) !== file.updationTime ||
            !memberships.delete(key)
        )
            return false;
    }
    return memberships.size === 0;
};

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

export const defaultSimilarImagesFormat = "same";

const loadSimilarImagesLibrary = async () => {
    const userID = ensureLocalUser().id;
    const [collections, files, trashIDs] = await Promise.all([
        savedAllCollections(),
        savedCollectionFiles(),
        savedTrashItemFileIDs(),
    ]);
    return similarImagesSnapshot(userID, collections, files, trashIDs);
};

export const findSimilarImagesForFile = async (
    sourceID: number,
    signal: AbortSignal,
) => {
    const byFile = await loadSimilarImagesLibrary();
    if (!byFile.has(sourceID)) return undefined;
    const candidates = [...byFile.values()].map(({ file }) => ({
        fileId: file.id,
        createdAtMicros: fileCreationTime(file),
    }));
    const { groups } = await scanSimilarImages(
        candidates,
        () => undefined,
        signal,
        sourceID,
    );
    return groups[0]?.fileIds.slice(1).map((id) => byFile.get(id)!.file);
};

export const matchesAlbumFilter = (
    group: SimilarImageGroup,
    included: ReadonlySet<number>,
) =>
    !included.size ||
    group.items.some(({ collectionIDs }) =>
        collectionIDs.some((id) => included.has(id)),
    );

export const findSimilarImages = async (
    onProgress: (progress: SimilarImagesProgress) => void,
    signal: AbortSignal,
    format = defaultSimilarImagesFormat,
    sameFilename = false,
    excludedAlbums?: ReadonlySet<number>,
): Promise<SimilarImagesResult> => {
    const byFile = await loadSimilarImagesLibrary();
    signal.throwIfAborted();
    const formats = new Set<string>();
    const candidates: SimilarImagesCandidate[] = [];
    const byName = new Map<string, SimilarImagesCandidate[]>();
    for (const { file, collectionIDs } of byFile.values()) {
        const ext = imageFormat(file);
        if (ext) formats.add(ext);
        // Exclude before grouping so a protected photo cannot consume a match
        // or influence which remaining copy is suggested for removal.
        if (
            excludedAlbums &&
            collectionIDs.some((id) => excludedAlbums.has(id))
        )
            continue;
        if (
            format !== "all" &&
            (!ext || (format !== "same" && format !== "ext:" + ext))
        )
            continue;
        const candidate: SimilarImagesCandidate = {
            fileId: file.id,
            createdAtMicros: fileCreationTime(file),
            ...(format === "same" ? { partition: ext } : {}),
        };
        if (!sameFilename) {
            candidates.push(candidate);
            continue;
        }
        // Match the displayed name, including the extension. Keep any original
        // format restriction even when a display name was edited.
        const name = fileFileName(file).normalize("NFC").toLowerCase();
        if (!name) continue;
        const key = JSON.stringify([candidate.partition, name]);
        const matches = byName.get(key) ?? [];
        matches.push(candidate);
        byName.set(key, matches);
    }
    // Only index repeated names. An opaque partition keeps filenames in the UI.
    for (const matches of byName.values()) {
        if (matches.length < 2) continue;
        const partition = String(matches[0]!.fileId);
        for (const candidate of matches)
            candidates.push({ ...candidate, partition });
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

// Match the timestamped export format against the stored instant, allowing
// for timezone offsets without assuming the viewer's current timezone.
export const filenameDate = (file: EnteFile) => {
    const match =
        /^(\d{4})_(\d{2})_(\d{2})__(\d{2})_(\d{2})_(\d{2})_\d+\.jpe?g$/i.exec(
            file.metadata.title,
        );
    if (!match) return undefined;
    const [, year, month, day, hour, minute, second] = match;
    const date = Date.parse(
        `${year}-${month}-${day}T${hour}:${minute}:${second}Z`,
    );
    const offset = Math.abs(
        date - Math.floor(file.metadata.creationTime / 1e6) * 1000,
    );
    if (offset <= 14 * 3600000 && offset % 900000 === 0) return date;
    return undefined;
};

const rankItem = (item: SimilarImageItem): RankedItem => {
    const { file } = item;
    const data = file.pubMagicMetadata?.data;
    const saved = recordedPhotoDate(file)?.getTime();
    const named = saved === undefined ? filenameDate(file) : undefined;
    return {
        item,
        pixels: data?.w && data.h ? data.w * data.h : 0,
        jpeg: imageFormat(file) === "jpg",
        date: saved ?? named ?? fileCreationTime(file) / 1000,
        evidence:
            saved !== undefined
                ? data?.editedTime !== undefined
                    ? 3
                    : 2
                : named !== undefined
                  ? 1
                  : 0,
    };
};

export const compareSimilarImageItems = (
    a: SimilarImageItem,
    b: SimilarImageItem,
    keeper: SimilarImagesKeeper = "favorite",
) =>
    (keeper === "size" ? 0 : Number(b.isFavorite) - Number(a.isFavorite)) ||
    (b.size ?? 0) - (a.size ?? 0) ||
    fileFileName(a.file).localeCompare(fileFileName(b.file)) ||
    a.file.id - b.file.id;

const bestCopies = (items: SimilarImageItem[]) => {
    const ranked = items.map(rankItem);
    // Use a common reference for each resolution so the 10% tie rule
    // produces a consistent order even with three or more copies.
    const largestJPEG = new Map<number, number>();
    for (const { pixels, jpeg, item } of ranked) {
        if (jpeg && pixels && item.size)
            largestJPEG.set(
                pixels,
                Math.max(largestJPEG.get(pixels) ?? 0, item.size),
            );
    }
    const smallerJPEG = ({ pixels, jpeg, item }: RankedItem) =>
        Number(
            jpeg &&
                item.size &&
                (largestJPEG.get(pixels) ?? 0) >= item.size * 1.1,
        );
    return ranked
        .sort(
            (a, b) =>
                Number(b.item.isFavorite) - Number(a.item.isFavorite) ||
                b.pixels - a.pixels ||
                smallerJPEG(a) - smallerJPEG(b) ||
                b.evidence - a.evidence ||
                a.date - b.date ||
                compareSimilarImageItems(a.item, b.item),
        )
        .map(({ item }) => item);
};

export const formatPhotoTimeSpan = (ms: number, locale: string) => {
    const day = 86400000;
    const year = 365.2425 * day;
    const units = [
        ["year", year],
        ["month", year / 12],
        ["day", day],
        ["hour", 3600000],
        ["minute", 60000],
        ["second", 1000],
        ["millisecond", 1],
    ] as const;
    const [unit, scale] = units.find(([, size]) => ms >= size)!;
    return new Intl.NumberFormat(locale, {
        style: "unit",
        unit,
        unitDisplay: "short",
        maximumFractionDigits: unit === "second" ? 3 : 0,
    }).format(ms / scale);
};

const sameKnownCameraModel = (a: EnteFile, b: EnteFile) => {
    const make = fileCameraMake(a);
    const model = fileCameraModel(a);
    return (
        !!make &&
        !!model &&
        make === fileCameraMake(b) &&
        model === fileCameraModel(b)
    );
};

const isBracketPair = (a: EnteFile, b: EnteFile) => {
    if (a.metadata.hash === b.metadata.hash) return false;
    const gap = Math.abs(a.metadata.creationTime - b.metadata.creationTime);
    // Subsecond timestamps can distinguish frames within one bracket.
    return gap === 0 || (gap <= 1_000_000 && sameKnownCameraModel(a, b));
};

const hasRawSequence = (items: SimilarImageItem[]) => {
    const sequences = new Map<string, Map<number, EnteFile[]>>();
    for (const { file } of items) {
        const { title, creationTime, hash } = file.metadata;
        if (!hash || !creationTime) continue;
        const match =
            /^(.*?)(\d+)\.(arw|cr2|cr3|nef|nrw|raf|orf|rw2|dng|pef|srw|raw)$/i.exec(
                title,
            );
        if (!match) continue;
        const [, prefix, digits, ext] = match;
        const number = Number(digits);
        if (!Number.isSafeInteger(number)) continue;
        const key = `${ext!.toLowerCase()}:${prefix!.toLowerCase()}`;
        const frames = sequences.get(key) ?? new Map<number, EnteFile[]>();
        sequences.set(key, frames);
        const copies = frames.get(number) ?? [];
        copies.push(file);
        frames.set(number, copies);
    }
    // A three-frame bracket can split across groups, leaving only its endpoints.
    for (const frames of sequences.values()) {
        for (const [number, copies] of frames) {
            for (const neighbor of [number + 1, number + 2]) {
                const other = frames.get(neighbor);
                if (
                    other &&
                    copies.some((a) => other.some((b) => isBracketPair(a, b)))
                )
                    return true;
            }
        }
    }
    return false;
};

// An export can label the camera's local clock as UTC. Only discount that
// offset when the filename independently corroborates the keeper's instant.
const hasCorroboratedExportTime = (file: EnteFile, keeper: EnteFile) => {
    const data = file.pubMagicMetadata?.data;
    const kept = keeper.pubMagicMetadata?.data;
    if (
        !data?.dateTime ||
        data.dateTime !== kept?.dateTime ||
        kept.offsetTime ||
        data.editedTime !== undefined ||
        kept.editedTime !== undefined ||
        !["Z", "+00:00", "+0000"].includes(data.offsetTime ?? "")
    )
        return false;
    if (!sameKnownCameraModel(file, keeper)) return false;
    const localAsUTC = Date.parse(`${data.dateTime}Z`);
    const instant = keeper.metadata.creationTime / 1000;
    const difference = Math.abs(localAsUTC - instant);
    return (
        file.metadata.creationTime / 1000 === localAsUTC &&
        difference > 0 &&
        difference <= 14 * 3600000 &&
        difference % 900000 === 0 &&
        iosExportUTCMilliseconds(file.metadata.title) ===
            Math.floor(instant / 1000) * 1000
    );
};

// GPS readings can drift between consecutive shots from the same position.
const locationToleranceMetres = 30;

const sameLocation = (a: Location, b: Location) => {
    const radians = Math.PI / 180;
    const meanLatitude = ((a.latitude + b.latitude) / 2) * radians;
    const longitudeGap = Math.abs(a.longitude - b.longitude);
    const east =
        Math.min(longitudeGap, 360 - longitudeGap) * Math.cos(meanLatitude);
    const north = a.latitude - b.latitude;
    const distanceMetres = Math.hypot(north, east) * radians * 6371000;
    return distanceMetres <= locationToleranceMetres;
};

// Some cameras save the original JPEG or RAW path as the image description.
// Match only a complete DCIM path, even if the file was renamed after export.
const isCameraPathCaption = (caption: string) =>
    /^(?:[a-z]:)?[\\/]?dcim[\\/]\d{3}[a-z0-9_]{5}[\\/][a-z0-9_]{8}\.[a-z0-9]{3,4}$/i.test(
        caption,
    );

const aspectRatio = (file: EnteFile) => {
    const { w, h } = file.pubMagicMetadata?.data ?? {};
    return w && h && w > 0 && h > 0 ? w / h : undefined;
};

// Compare total pixels and allow for rounding when a copy is resized.
const downsizedCopies = (items: SimilarImageItem[]) => {
    const ids = new Set<number>();
    const keeper = items[0]?.file;
    const original = keeper?.pubMagicMetadata?.data;
    if (!original?.w || !original.h || original.w <= 0 || original.h <= 0)
        return ids;
    const ratio = original.w / original.h;
    for (const item of items.slice(1)) {
        if (!canSuggestRemoval(item)) continue;
        const { w, h } = item.file.pubMagicMetadata?.data ?? {};
        if (!w || !h || w <= 0 || h <= 0) continue;
        if (w * h * 2 > original.w * original.h) continue;
        const copyRatio = w / h;
        if (Math.max(ratio, copyRatio) <= 1.01 * Math.min(ratio, copyRatio))
            ids.add(item.file.id);
    }
    return ids;
};

export const reviewDetails = (
    items: SimilarImageItem[],
    namedPeople: NamedPeopleByFile,
    selected?: Set<number>,
) => {
    const retained: EnteFile[] = [];
    const removed: EnteFile[] = [];
    let earliest = Infinity;
    let latest = -Infinity;
    for (const [index, item] of items.entries()) {
        const date = recordedPhotoDate(item.file)?.getTime();
        if (date !== undefined) {
            earliest = Math.min(earliest, date);
            latest = Math.max(latest, date);
        }
        const remove = selected
            ? selected.has(item.file.id)
            : index > 0 && canSuggestRemoval(item);
        (remove ? removed : retained).push(item.file);
    }
    const retainedLocations = retained
        .map(fileLocation)
        .filter((location) => location !== undefined);
    const removedLocations = removed
        .map(fileLocation)
        .filter((location) => location !== undefined);
    const reasons = new Set<ReviewReason>();
    if (hasRawSequence(items)) reasons.add("bracket");
    const retainedRatios = retained
        .map(aspectRatio)
        .filter((ratio) => ratio !== undefined);
    const dates = new Set(
        retained.map((file) => recordedPhotoDate(file)?.getTime()),
    );
    const offsets = new Set(
        items
            .map(({ file }) => file.pubMagicMetadata?.data.offsetTime)
            .filter(Boolean),
    );
    const retainedPeople = new Set(
        retained.flatMap((file) =>
            (namedPeople.get(file.id) ?? []).map(({ id }) => id),
        ),
    );
    const missingPeople: MissingPeople[] = [];
    for (const file of removed) {
        const ratio = aspectRatio(file);
        // Compare the larger ratio to the smaller so the keeper choice
        // doesn't change the threshold. Ignore ordinary resize rounding.
        if (
            ratio !== undefined &&
            retainedRatios.length &&
            retainedRatios.every(
                (other) =>
                    Math.max(ratio, other) >= 1.1 * Math.min(ratio, other),
            )
        )
            reasons.add("aspect");
        const date = recordedPhotoDate(file)?.getTime();
        if (date !== undefined && !dates.has(date))
            reasons.add(
                dates.size === 1 && dates.has(undefined) ? "date" : "conflict",
            );
        const data = file.pubMagicMetadata?.data;
        const caption = data?.caption?.trim();
        if (
            caption &&
            !isCameraPathCaption(caption) &&
            !retained.some(
                (other) =>
                    other.pubMagicMetadata?.data.caption?.trim() === caption,
            )
        )
            reasons.add("caption");
        if (
            data?.editedName &&
            !retained.some((other) => fileFileName(other) === data.editedName)
        )
            reasons.add("edited_name");
        if (
            data?.editedTime !== undefined &&
            !retained.some(
                (other) =>
                    other.pubMagicMetadata?.data.editedTime === data.editedTime,
            )
        )
            reasons.add("edited_date");
        if (
            data?.offsetTime &&
            !retained.some(
                (other) =>
                    other.pubMagicMetadata?.data.offsetTime === data.offsetTime,
            ) &&
            !(
                offsets.size === 1 &&
                retained.some((other) => hasCorroboratedExportTime(file, other))
            )
        )
            reasons.add("offset");
        const make = fileCameraMake(file);
        const model = fileCameraModel(file);
        if (
            (make || model) &&
            !retained.some(
                (other) =>
                    (!make || make === fileCameraMake(other)) &&
                    (!model || model === fileCameraModel(other)),
            )
        )
            reasons.add("camera");
        if (file.metadata.fileType === FileType.livePhoto) {
            const clip = motionHash(file);
            if (
                !clip ||
                !retained.some(
                    (other) =>
                        other.metadata.fileType === FileType.livePhoto &&
                        motionHash(other) === clip,
                )
            )
                reasons.add("live");
        }
        const names = namedPeople
            .get(file.id)
            ?.filter(({ id }) => !retainedPeople.has(id))
            .map(({ name }) => name);
        if (names?.length) {
            reasons.add("people");
            missingPeople.push({
                fileID: file.id,
                fileName: fileFileName(file),
                names,
            });
        }
    }
    if (
        removedLocations.some(
            (location) =>
                !retainedLocations.some((keeper) =>
                    sameLocation(location, keeper),
                ),
        )
    )
        reasons.add("location");
    return {
        locatedCount: retainedLocations.length + removedLocations.length,
        reviewReasons: [...reasons],
        missingPeople,
        missingOffset: reasons.has("offset") && offsets.size === 1,
        dateSpanMs: latest > earliest ? latest - earliest : undefined,
    };
};

export const orderSimilarImageItems = (
    groups: SimilarImageGroup[],
    keeper: SimilarImagesKeeper,
    namedPeople: NamedPeopleByFile = new Map(),
    downsizedOnly = false,
) =>
    groups.flatMap((group) => {
        const items =
            keeper === "best"
                ? bestCopies(group.items)
                : keeper === "favorite"
                  ? group.items
                  : [...group.items].sort((a, b) =>
                        compareSimilarImageItems(a, b, keeper),
                    );
        const downsizedIDs = downsizedOnly ? downsizedCopies(items) : undefined;
        if (downsizedIDs?.size === 0) return [];
        return [
            {
                ...group,
                items,
                downsizedIDs,
                ...reviewDetails(items, namedPeople, downsizedIDs),
            },
        ];
    });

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

const suggestedFileIDs = (
    group: SimilarImageGroup,
    ignoredWarning?: ReviewFilter,
) => {
    if (group.reviewReasons?.some((reason) => reason !== ignoredWarning))
        return [];
    if (group.downsizedIDs) return [...group.downsizedIDs];
    return group.items
        .slice(1)
        .filter(canSuggestRemoval)
        .map(({ file }) => file.id);
};

// Only an explicit button press can override a warning. Keep those choices
// scoped to the visible groups, just like individual checkbox changes.
export const resetSimilarImageSelection = (
    groups: SimilarImageGroup[],
    previous: ReadonlyMap<number, Set<number>>,
    suggestFor?: ReviewFilter,
) => {
    const next = new Map(previous);
    for (const group of groups) {
        if (!suggestFor) next.set(group.id, new Set());
        else if (group.reviewReasons?.some((reason) => reason === suggestFor))
            next.set(group.id, new Set(suggestedFileIDs(group, suggestFor)));
        else next.delete(group.id);
    }
    return next;
};

export const suggestedSimilarImageSelection = (
    groups: SimilarImageGroup[],
    overrides: ReadonlyMap<number, Set<number>> = new Map(),
) =>
    new Set(
        groups.flatMap((group) => {
            const override = overrides.get(group.id);
            if (override)
                return [...override].filter(
                    (fileID) =>
                        !group.downsizedIDs || group.downsizedIDs.has(fileID),
                );
            return suggestedFileIDs(group);
        }),
    );

export const toggleSimilarImageSelection = (
    selected: Set<number>,
    group: SimilarImageGroup,
    fileID: number,
) => {
    const next = new Set(selected);
    if (next.delete(fileID)) return next;
    if (group.downsizedIDs && !group.downsizedIDs.has(fileID)) return next;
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
    let groupCount = 0;
    for (const { items } of groups) {
        const before = count;
        for (const item of items) {
            if (selected.has(item.file.id)) {
                count++;
                size += item.size ?? 0;
            }
        }
        if (count > before) groupCount++;
    }
    return { count, size, groupCount };
};
