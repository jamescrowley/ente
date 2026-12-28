import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import { ItemVisibility } from "ente-media/file-metadata";
import { FileType } from "ente-media/file-type";
import { expect, test, vi } from "vitest";
import {
    findSimilarImages,
    formatPhotoTimeSpan,
    orderSimilarImageItems,
    recordedPhotoDate,
    sameReviewLibrary,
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
        key: "test-key",
        updationTime: 1,
        publicURLs: [],
        sharees: [],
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

const rank = (files: EnteFile[]) => {
    const items = [
        ...similarImagesSnapshot(1, collections, files, new Set()).values(),
    ];
    const group = {
        id: 1,
        items,
        tier: "close",
        furthestDistance: 0,
        totalSize: 0,
        newest: 0,
    } satisfies SimilarImageGroup;
    return orderSimilarImageItems([group], "best")[0]!;
};

test("larger GoPro JPEG ranks first, but a saved date on the smaller copy requires review", () => {
    const larger = file(1, 1, 11355398);
    const dated = file(2, 1, 6049541);
    for (const entry of [larger, dated]) {
        entry.metadata.title = "GOPR0665.JPG";
        entry.pubMagicMetadata = {
            data: { w: 5568, h: 4176 },
        } as EnteFile["pubMagicMetadata"];
    }
    dated.pubMagicMetadata!.data.dateTime = "2022-03-01T13:37:27.000";
    expect(recordedPhotoDate(larger)).toBeUndefined();
    const group = rank([dated, larger]);
    expect(group.items[0]!.file.id).toBe(1);
    expect(group.reviewReasons).toEqual(["date"]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    expect(
        suggestedSimilarImageSelection([group], new Map([[1, new Set([2])]])),
    ).toEqual(new Set([2]));
});

test("a corroborated Facebook filename wins a near tie in JPEG sizes", () => {
    const named = file(1, 1, 543863);
    named.metadata.title = "2012_12_27__09_44_54_10100376866593489.jpg";
    named.metadata.creationTime = Date.parse("2012-12-26T22:44:54Z") * 1000;
    const random = file(2, 1, 543909);
    random.metadata.title = "QVZqVWJOSzdmWG55NTA4S096NzVBQzhB.jpeg";
    random.metadata.creationTime = Date.parse("2025-01-07T01:28:51Z") * 1000;
    for (const entry of [named, random])
        entry.pubMagicMetadata = {
            data: { w: 1200, h: 1600 },
        } as EnteFile["pubMagicMetadata"];
    const group = rank([random, named]);
    expect(group.items[0]!.file.id).toBe(1);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set([2]));
});

test("favorites take priority, then resolution, with conflicting metadata flagged", () => {
    const small = file(1, 1, 500);
    const large = file(2, 1, 100);
    small.pubMagicMetadata = {
        data: {
            w: 100,
            h: 100,
            caption: "Trip",
            lat: 1,
            long: 2,
            dateTime: "2012-01-01T10:00:00",
        },
    } as EnteFile["pubMagicMetadata"];
    large.pubMagicMetadata = {
        data: { w: 200, h: 200, dateTime: "2013-01-01T10:00:00" },
    } as EnteFile["pubMagicMetadata"];
    const group = rank([small, large]);
    expect(group.items[0]!.file.id).toBe(2);
    expect(group.reviewReasons).toEqual(["conflict", "caption", "location"]);
    expect(rank([small, large, file(3, 3)]).items[0]!.file.id).toBe(3);
});

test("unchanged background pulls preserve review, but changes to membership, file versions or favorites invalidate it", () => {
    const before = {
        userID: 1,
        collectionFiles: [{ ...file(1, 1), updationTime: 1 }],
        reviewableIDs: new Set([1]),
        favoriteFileIDs: new Set<number>(),
    };
    const pulled = {
        ...before,
        collectionFiles: before.collectionFiles.map((entry) => ({ ...entry })),
    };
    expect(sameReviewLibrary(before, pulled)).toBe(true);
    expect(
        sameReviewLibrary(before, { ...pulled, favoriteFileIDs: new Set([1]) }),
    ).toBe(false);
    expect(
        sameReviewLibrary(before, {
            ...pulled,
            collectionFiles: [...pulled.collectionFiles, file(1, 2)],
        }),
    ).toBe(false);
    pulled.collectionFiles[0]!.updationTime++;
    expect(sameReviewLibrary(before, pulled)).toBe(false);
});

test("show the maximum saved time gap across a burst, even when the keeper is in the middle", () => {
    const burst = [204, 162, 479].map((ms, index) => {
        const entry = file(index + 1, 1);
        entry.pubMagicMetadata = {
            data: { dateTime: `2019-02-08T15:39:40.${ms}` },
        } as EnteFile["pubMagicMetadata"];
        return entry;
    });
    const pair = rank(burst.slice(0, 2));
    expect(pair.reviewReasons).toEqual(["conflict"]);
    expect(pair.dateSpanMs).toBe(42);
    expect(suggestedSimilarImageSelection([pair])).toEqual(new Set());
    const group = rank([...burst, file(1, 3)]);
    expect(group.items[0]!.file.id).toBe(1);
    expect(group.dateSpanMs).toBe(317);
    expect(formatPhotoTimeSpan(42, "en-US")).toBe("42 ms");
    expect(formatPhotoTimeSpan(1000, "en-US")).toBe("1 sec");
    expect(formatPhotoTimeSpan(1096 * 86400000, "en-US")).toBe("3 yrs");
});
