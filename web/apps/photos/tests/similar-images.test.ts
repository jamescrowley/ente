import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import { ItemVisibility } from "ente-media/file-metadata";
import { FileType } from "ente-media/file-type";
import { expect, test, vi } from "vitest";
import {
    findSimilarImages,
    orderSimilarImageItems,
    recordedPhotoDate,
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

test("format matching partitions original extensions and JPEG includes JPG", async () => {
    const names = ["photo.JPEG", "copy.jpg", "copy.png", "noExtension"];
    savedCollections.mockResolvedValue(collections);
    savedFiles.mockResolvedValue(
        names.map((title, i) => {
            const entry = file(i + 1, 1);
            entry.metadata.title = title;
            return entry;
        }),
    );
    savedTrash.mockResolvedValue(new Set());
    scan.mockResolvedValue({ groups: [], checked: 0, stale: false });
    const run = (format: string) =>
        findSimilarImages(vi.fn(), new AbortController().signal, format);
    const same = await run("same");
    expect(same.formats).toEqual(["jpg", "png"]);
    expect(same.eligible).toBe(3);
    expect(scan).toHaveBeenLastCalledWith(
        [
            { fileId: 3, createdAtMicros: 3000, partition: "png" },
            { fileId: 2, createdAtMicros: 2000, partition: "jpg" },
            { fileId: 1, createdAtMicros: 1000, partition: "jpg" },
        ],
        expect.any(Function),
        expect.any(AbortSignal),
    );
    expect((await run("ext:jpg")).eligible).toBe(2);
    expect((await run("all")).eligible).toBe(4);
});

test("prefer a recorded date over a larger fallback timestamp, keeping favorites and manual choices", () => {
    const larger = file(1, 1, 500);
    const dated = file(2, 1, 100);
    dated.pubMagicMetadata = {
        data: { dateTime: "2012-12-27T09:16:09" },
    } as EnteFile["pubMagicMetadata"];
    const camera = file(3, 1, 200);
    camera.pubMagicMetadata = {
        data: { cameraModel: "Camera" },
    } as EnteFile["pubMagicMetadata"];
    const items = [
        ...similarImagesSnapshot(
            1,
            collections,
            [larger, dated, camera, file(4, 3)],
            new Set(),
        ).values(),
    ];
    const group = {
        id: 1,
        items,
        tier: "close",
        furthestDistance: 0,
        totalSize: 900,
        newest: 4000,
    } satisfies SimilarImageGroup;
    expect(recordedPhotoDate(larger)).toBeUndefined();
    expect(recordedPhotoDate(dated)?.getFullYear()).toBe(2012);
    const ordered = orderSimilarImageItems([group], "metadata");
    expect(ordered[0]!.items.map(({ file }) => file.id)).toEqual([2, 3, 4, 1]);
    expect(suggestedSimilarImageSelection(ordered)).toEqual(new Set([1, 3]));
    expect(
        suggestedSimilarImageSelection(
            ordered,
            new Map([[group.id, new Set([2])]]),
        ),
    ).toEqual(new Set([2]));
    expect(orderSimilarImageItems([group], "size")[0]!.items[0]!.file.id).toBe(
        1,
    );
});
