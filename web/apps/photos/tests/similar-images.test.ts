import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import { ItemVisibility } from "ente-media/file-metadata";
import { FileType } from "ente-media/file-type";
import { expect, test, vi } from "vitest";
import {
    findSimilarImages,
    similarImageSelectionSummary,
    similarImagesSnapshot,
    sortSimilarImageGroups,
    suggestedSimilarImageSelection,
    toggleSimilarImageSelection,
    type SimilarImageGroup,
} from "../src/services/similar-images";

const { scan, savedFiles, savedCollections, savedTrash } = vi.hoisted(() => ({
    scan: vi.fn(),
    savedFiles: vi.fn(),
    savedCollections: vi.fn(),
    savedTrash: vi.fn(),
}));
vi.mock("ente-accounts/services/user", () => ({
    ensureLocalUser: () => ({ id: 1 }),
}));
vi.mock("ente-new/photos/services/ml", () => ({ scanSimilarImages: scan }));
vi.mock("ente-new/photos/services/photos-fdb", () => ({
    savedCollectionFiles: savedFiles,
}));
vi.mock("ente-new/photos/services/trash", () => ({
    savedTrashItemFileIDs: savedTrash,
}));
vi.mock("ente-new/photos/services/collection", async (importActual) => ({
    ...(await importActual<
        typeof import("ente-new/photos/services/collection")
    >()),
    savedAllCollections: savedCollections,
}));

const album = (
    id: number,
    owner = 1,
    type = "album",
    hidden = false,
): Collection =>
    ({
        id,
        owner: { id: owner },
        type,
        name: `Album ${id}`,
        ...(hidden
            ? { magicMetadata: { data: { visibility: ItemVisibility.hidden } } }
            : {}),
    }) as Collection;
const file = (
    id: number,
    collectionID: number,
    size = 100,
    ownerID = 1,
    fileType: FileType = FileType.image,
): EnteFile =>
    ({
        id,
        collectionID,
        ownerID,
        metadata: { fileType, title: `Photo ${id}`, creationTime: id * 1000 },
        info: { fileSize: size },
    }) as EnteFile;

const collections = [
    album(1),
    album(2, 1, "album", true),
    album(3, 1, "favorites"),
    album(4, 2),
];
const files = [
    file(1, 1),
    file(1, 3),
    file(2, 1, 300),
    file(3, 1),
    file(3, 2),
    file(4, 1, 200, 2),
    file(5, 1, 100, 1, FileType.video),
    file(6, 1),
    file(7, 1, 150, 1, FileType.livePhoto),
    file(8, 4),
    file(9, 1),
    file(9, 99),
    file(10, 99),
];

test("snapshot considers hidden memberships, trash, ownership, type and all album associations", () => {
    const result = similarImagesSnapshot(1, collections, files, new Set([6]));
    expect([...result.keys()]).toEqual([1, 2, 7, 8, 9]);
    expect(result.get(1)).toMatchObject({
        isFavorite: true,
        collectionIDs: [1, 3],
        trashSourceCollectionID: 1,
    });
    expect(result.get(8)?.trashSourceCollectionID).toBeUndefined();
    expect(result.get(9)?.trashSourceCollectionID).toBeUndefined();
});

test("scan passes eligible unique candidates and uses returned tiers, actual sizes and coverage", async () => {
    savedCollections.mockResolvedValue(collections);
    savedFiles.mockResolvedValue(files);
    savedTrash.mockResolvedValue(new Set([6]));
    scan.mockResolvedValue({
        groups: [
            { fileIds: [2, 1], tier: "close", furthestDistance: 0.0009 },
            { fileIds: [8, 7], tier: "similar", furthestDistance: 0.01 },
        ],
        checked: 4,
        stale: true,
    });
    const result = await findSimilarImages(
        vi.fn(),
        new AbortController().signal,
    );
    expect(scan.mock.calls[0]![0]).toEqual(
        [9, 8, 7, 2, 1].map((fileId) => ({
            fileId,
            createdAtMicros: fileId * 1000,
        })),
    );
    expect(result).toMatchObject({
        eligible: 5,
        checked: 4,
        stale: true,
        groups: [
            { tier: "close", totalSize: 400 },
            { tier: "similar", totalSize: 250 },
        ],
    });
    expect(result.groups[0]!.items.map(({ file }) => file.id)).toEqual([1, 2]);
    const selected = suggestedSimilarImageSelection(result.groups);
    expect(selected).toEqual(new Set([2]));
    expect(
        similarImageSelectionSummary(
            result.groups.filter(({ tier }) => tier === "close"),
            selected,
        ),
    ).toEqual({ count: 1, size: 300 });
    expect(
        similarImageSelectionSummary(
            result.groups.filter(({ tier }) => tier === "similar"),
            selected,
        ),
    ).toEqual({ count: 0, size: 0 });
    expect(toggleSimilarImageSelection(selected, result.groups[0]!, 1)).toEqual(
        selected,
    );
    expect(
        toggleSimilarImageSelection(new Set(), result.groups[0]!, 1),
    ).toEqual(new Set([1]));
    expect(toggleSimilarImageSelection(selected, result.groups[1]!, 8)).toEqual(
        selected,
    );
    expect(
        sortSimilarImageGroups(result.groups, "newest").map(({ tier }) => tier),
    ).toEqual(["similar", "close"]);
    expect(
        sortSimilarImageGroups(result.groups, "size").map(({ tier }) => tier),
    ).toEqual(["close", "similar"]);
});

test("unselecting an item allows selecting a different member while retaining one", () => {
    const items = [
        ...similarImagesSnapshot(1, collections, files, new Set([6])).values(),
    ].slice(0, 2);
    const group = { items } as SimilarImageGroup;
    const original = new Set([2]);
    const unselected = toggleSimilarImageSelection(original, group, 2);
    expect(toggleSimilarImageSelection(unselected, group, 1)).toEqual(
        new Set([1]),
    );
    expect(original).toEqual(new Set([2]));
});
