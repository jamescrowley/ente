import { ensureLocalUser } from "ente-accounts/services/user";
import log from "ente-base/log";
import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import {
    addToCollection,
    canAddFilesToCollection,
    moveToTrash,
    savedAllCollections,
} from "ente-new/photos/services/collection";
import { savedCollectionFiles } from "ente-new/photos/services/photos-fdb";
import { savedTrashItemFileIDs } from "ente-new/photos/services/trash";
import {
    similarImagesSnapshot,
    type SimilarImageGroup,
    type SimilarImageItem,
} from "./similar-images";

interface Replacement {
    retained: SimilarImageItem[];
    removed: SimilarImageItem[];
}

export interface SimilarImageRemoval {
    userID: number;
    replacements: Replacement[];
    trash: EnteFile[];
    additions: Map<number, EnteFile[]>;
    sharedAlbums: Set<number>;
}

/** Freeze the visible selection and the unchecked copies in each group. */
export const planSimilarImageRemoval = (
    userID: number,
    groups: SimilarImageGroup[],
    selected: Set<number>,
    collections: Collection[],
): SimilarImageRemoval => {
    const byID = new Map(
        collections.map((collection) => [collection.id, collection]),
    );
    const plan: SimilarImageRemoval = {
        userID,
        replacements: [],
        trash: [],
        additions: new Map(),
        sharedAlbums: new Set(),
    };
    const seen = new Set<number>();
    for (const { items } of groups) {
        const removed = items.filter(({ file }) => selected.has(file.id));
        if (!removed.length) continue;
        const retained = items.filter(({ file }) => !selected.has(file.id));
        if (!retained.length)
            throw new Error("Every group must retain an image");
        for (const { file } of items) {
            if (file.ownerID !== userID || seen.has(file.id))
                throw new Error("Invalid or overlapping image groups");
            seen.add(file.id);
        }
        plan.replacements.push({ retained, removed });
        const covered = new Set(retained.flatMap((item) => item.collectionIDs));
        const missing = new Set<number>();
        for (const item of removed) {
            const { file, trashSourceCollectionID } = item;
            if (
                trashSourceCollectionID !== file.collectionID ||
                byID.get(file.collectionID)?.owner.id !== userID
            )
                throw new Error("Missing owned trash source");
            plan.trash.push(file);
            for (const id of item.collectionIDs) {
                const album = byID.get(id);
                if (!album) throw new Error("Unknown album");
                if (
                    album.owner.id !== userID ||
                    album.sharees.length ||
                    album.publicURLs.length
                )
                    plan.sharedAlbums.add(id);
                // Mobile only auto-adds to albums, never to system collections.
                if (
                    album.type !== "favorites" &&
                    album.type !== "uncategorized" &&
                    !covered.has(id)
                )
                    missing.add(id);
            }
        }
        for (const id of missing) {
            const files = plan.additions.get(id) ?? [];
            for (const item of retained) files.push(item.file);
            plan.additions.set(id, files);
        }
    }
    if (!plan.trash.length || plan.trash.length !== selected.size)
        throw new Error("Selection does not match visible images");
    return plan;
};

const readCurrentLibrary = async (plan: SimilarImageRemoval) => {
    if (ensureLocalUser().id !== plan.userID)
        throw new Error("Account changed");
    const [collections, files, trash] = await Promise.all([
        savedAllCollections(),
        savedCollectionFiles(),
        savedTrashItemFileIDs(),
    ]);
    const ids = new Set<number>();
    for (const { retained, removed } of plan.replacements) {
        for (const { file } of retained) ids.add(file.id);
        for (const { file } of removed) ids.add(file.id);
    }
    const current = similarImagesSnapshot(
        plan.userID,
        collections,
        files.filter((file) => ids.has(file.id)),
        trash,
    );
    return {
        current,
        collections: new Map(collections.map((album) => [album.id, album])),
    };
};

const unchanged = (item: SimilarImageItem, copy: SimilarImageItem) =>
    copy.file.updationTime === item.file.updationTime &&
    copy.trashSourceCollectionID === item.trashSourceCollectionID &&
    copy.collectionIDs.length === item.collectionIDs.length &&
    copy.collectionIDs.every((id, index) => id === item.collectionIDs[index]);

const verifyMemberships = (
    plan: SimilarImageRemoval,
    library: Awaited<ReturnType<typeof readCurrentLibrary>>,
    afterAdding: boolean,
) => {
    const { current, collections } = library;
    for (const { retained, removed } of plan.replacements) {
        const covered = new Set<number>();
        for (const item of retained) {
            const copy = current.get(item.file.id);
            if (!copy || (!afterAdding && !unchanged(item, copy))) return false;
            for (const id of copy.collectionIDs) covered.add(id);
        }
        for (const item of removed) {
            const copy = current.get(item.file.id);
            if (!copy || !unchanged(item, copy)) return false;
            for (const id of item.collectionIDs) {
                const album = collections.get(id);
                if (!album) return false;
                if (
                    (album.owner.id !== plan.userID ||
                        album.sharees.length ||
                        album.publicURLs.length) &&
                    !plan.sharedAlbums.has(id)
                )
                    return false;
                if (
                    afterAdding &&
                    album.type !== "favorites" &&
                    album.type !== "uncategorized" &&
                    !covered.has(id)
                )
                    return false;
            }
        }
    }
    if (afterAdding) {
        for (const [id, files] of plan.additions) {
            if (
                !files.every((file) =>
                    current.get(file.id)?.collectionIDs.includes(id),
                )
            )
                return false;
        }
    }
    return true;
};

export type SimilarImageRemovalResult =
    "success" | "changed" | "permission" | "albums" | "trash" | "sync";

export const executeSimilarImageRemoval = async (
    plan: SimilarImageRemoval,
    sync: () => Promise<void>,
): Promise<SimilarImageRemovalResult> => {
    let stage: SimilarImageRemovalResult = "sync";
    try {
        await sync();
        const library = await readCurrentLibrary(plan);
        if (!verifyMemberships(plan, library, false)) return "changed";
        // Preflight every destination before the first write.
        for (const id of plan.additions.keys()) {
            const album = library.collections.get(id)!;
            if (!canAddFilesToCollection(album, plan.userID))
                return "permission";
        }
        if (plan.additions.size) {
            stage = "albums";
            for (const [id, files] of plan.additions)
                await addToCollection(library.collections.get(id)!, files);
            await sync();
            if (!verifyMemberships(plan, await readCurrentLibrary(plan), true))
                return "albums";
        }
        stage = "trash";
        await moveToTrash(plan.trash);
        await sync();
        const trashed = await savedTrashItemFileIDs();
        return plan.trash.every((file) => trashed.has(file.id))
            ? "success"
            : "trash";
    } catch (error) {
        log.error("Similar image removal failed", error);
        // Album additions and trash requests can each span multiple batches.
        if (stage !== "sync") {
            await sync().catch((e: unknown) =>
                log.error("Failed to reconcile similar image removal", e),
            );
        }
        return stage;
    }
};
