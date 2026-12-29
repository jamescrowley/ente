import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import { ItemVisibility } from "ente-media/file-metadata";
import { FileType } from "ente-media/file-type";
import { expect, test, vi } from "vitest";
import {
    executeSimilarImageRemoval,
    planSimilarImageRemoval,
} from "../src/services/similar-image-removal";
import {
    filenameDate,
    findSimilarImages,
    findSimilarImagesForFile,
    formatPhotoTimeSpan,
    matchesAlbumFilter,
    matchesReviewFilter,
    namedPeopleByFile,
    orderSimilarImageItems,
    recordedPhotoDate,
    resetSimilarImageSelection,
    reviewDetails,
    sameReviewLibrary,
    similarImageSelectionSummary,
    similarImagesSnapshot,
    sortSimilarImageGroups,
    suggestedSimilarImageSelection,
    toggleSimilarImageSelection,
    type SimilarImageGroup,
} from "../src/services/similar-images";

const {
    scan,
    savedFiles,
    savedCollections,
    savedTrash,
    addToCollection,
    moveToTrash,
} = vi.hoisted(() => ({
    scan: vi.fn(),
    addToCollection: vi.fn(),
    moveToTrash: vi.fn(),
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
    addToCollection,
    moveToTrash,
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

test("viewer lookup searches eligible library photos and preserves nearest-first order", async () => {
    savedFiles.mockResolvedValueOnce(files);
    savedCollections.mockResolvedValueOnce(collections);
    savedTrash.mockResolvedValueOnce(new Set([6]));
    scan.mockResolvedValueOnce({ groups: [{ fileIds: [1, 8, 2] }] });
    const signal = new AbortController().signal;
    const matches = await findSimilarImagesForFile(1, signal);
    expect(matches?.map(({ id }) => id)).toEqual([8, 2]);
    expect(scan).toHaveBeenLastCalledWith(
        [1, 2, 7, 8, 9].map((fileId) => ({
            fileId,
            createdAtMicros: fileId * 1000,
        })),
        expect.any(Function),
        signal,
        1,
    );
});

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

test("album filters keep cross-album matches and exclude every membership before grouping", async () => {
    savedCollections.mockResolvedValueOnce([
        ...collections,
        album(5),
        album(6),
    ]);
    savedFiles.mockResolvedValueOnce([
        file(1, 1),
        file(1, 5),
        file(2, 1),
        file(2, 6),
        file(3, 5),
    ]);
    savedTrash.mockResolvedValueOnce(new Set());
    scan.mockResolvedValueOnce({
        groups: [{ fileIds: [3, 1], tier: "close", furthestDistance: 0 }],
        checked: 2,
        stale: false,
    });
    const result = await findSimilarImages(
        vi.fn(),
        new AbortController().signal,
        "all",
        false,
        new Set([6]),
    );
    expect(scan).toHaveBeenLastCalledWith(
        [3, 1].map((fileId) => ({ fileId, createdAtMicros: fileId * 1000 })),
        expect.any(Function),
        expect.any(AbortSignal),
    );
    const group = result.groups[0]!;
    expect(group.items.map(({ file }) => file.id).sort()).toEqual([1, 3]);
    expect(matchesAlbumFilter(group, new Set([1]))).toBe(true);
    expect(matchesAlbumFilter(group, new Set([6, 5]))).toBe(true);
    expect(matchesAlbumFilter(group, new Set([6]))).toBe(false);
    expect(matchesAlbumFilter(group, new Set())).toBe(true);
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
        "all",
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
    ).toEqual({ count: 1, size: 300, groupCount: 1 });
    expect(
        similarImageSelectionSummary(
            result.groups.filter(({ tier }) => tier === "similar"),
            selected,
        ),
    ).toEqual({ count: 0, size: 0, groupCount: 0 });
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

test("the default scan separates RAW from developed JPEGs and treats JPG and JPEG alike", async () => {
    const names = ["photo.JPEG", "copy.jpg", "photo.ARW", "noExtension"];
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
    const run = (format?: string) =>
        findSimilarImages(vi.fn(), new AbortController().signal, format);
    const same = await run();
    expect(same.formats).toEqual(["arw", "jpg"]);
    expect(same.eligible).toBe(3);
    expect(scan).toHaveBeenLastCalledWith(
        [
            { fileId: 3, createdAtMicros: 3000, partition: "arw" },
            { fileId: 2, createdAtMicros: 2000, partition: "jpg" },
            { fileId: 1, createdAtMicros: 1000, partition: "jpg" },
        ],
        expect.any(Function),
        expect.any(AbortSignal),
    );
    expect((await run("ext:jpg")).eligible).toBe(2);
    expect((await run("all")).eligible).toBe(4);
});

test("same filename scans repeated names independently of other close matches", async () => {
    const entries = [
        "IMG_4188.jpg",
        "img_4188.JPG",
        "25693409735.jpg",
        "IMG_4188.png",
        "IMG_4188.png",
    ].map((title, index) => {
        const entry = file(index + 1, 1);
        entry.metadata.title = title;
        return entry;
    });
    savedCollections.mockResolvedValue(collections);
    savedFiles.mockResolvedValue([...entries, file(1, 3)]);
    savedTrash.mockResolvedValue(new Set());
    scan.mockResolvedValue({ groups: [], checked: 0, stale: false });
    const run = (format: string) =>
        findSimilarImages(vi.fn(), new AbortController().signal, format, true);
    const result = await run("all");
    expect(result.formats).toEqual(["jpg", "png"]);
    expect(result.eligible).toBe(4);
    expect(scan).toHaveBeenLastCalledWith(
        [
            { fileId: 5, createdAtMicros: 5000, partition: "4" },
            { fileId: 4, createdAtMicros: 4000, partition: "4" },
            { fileId: 2, createdAtMicros: 2000, partition: "1" },
            { fileId: 1, createdAtMicros: 1000, partition: "1" },
        ],
        expect.any(Function),
        expect.any(AbortSignal),
    );
    expect((await run("ext:jpg")).eligible).toBe(2);
    savedTrash.mockResolvedValue(new Set([2]));
    expect((await run("ext:jpg")).eligible).toBe(0);
});

test("same filename respects edited display names and the original format restriction", async () => {
    const first = file(1, 1);
    const second = file(2, 1);
    first.metadata.title = "original.jpg";
    second.metadata.title = "other.png";
    for (const entry of [first, second])
        entry.pubMagicMetadata = {
            data: { editedName: "Photo.jpg" },
        } as EnteFile["pubMagicMetadata"];
    savedCollections.mockResolvedValue(collections);
    savedFiles.mockResolvedValue([first, second]);
    savedTrash.mockResolvedValue(new Set());
    scan.mockResolvedValue({ groups: [], checked: 0, stale: false });
    const run = (format: string) =>
        findSimilarImages(vi.fn(), new AbortController().signal, format, true);
    expect((await run("all")).eligible).toBe(2);
    expect((await run("same")).eligible).toBe(0);
});

const rank = (files: EnteFile[], people = namedPeopleByFile([])) => {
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
    return orderSimilarImageItems([group], "best", people)[0]!;
};

test("downsized only selects substantially smaller copies with matching framing in a mixed group", () => {
    const copies = [
        [4000, 3000],
        [3900, 2925],
        [2000, 1500],
        [1080, 811],
        [1080, 1080],
        [1080, 800],
        [1000, 750],
        [1000, 0],
    ].map(([w, h], index) => {
        const entry = file(index + 1, index === 6 ? 3 : 1, 100 + index);
        entry.pubMagicMetadata = {
            data: { w, h },
        } as EnteFile["pubMagicMetadata"];
        return entry;
    });
    // Keep a full-size favorite first and protect the smaller favorite too.
    const source = rank([...copies, file(1, 3)]);
    const [group] = orderSimilarImageItems([source], "best", undefined, true);
    expect(group!.items).toHaveLength(copies.length);
    expect(group!.reviewReasons).toEqual([]);
    const selected = suggestedSimilarImageSelection([group!]);
    expect(selected).toEqual(new Set([3, 4]));
    expect(similarImageSelectionSummary([group!], selected).count).toBe(2);
    expect(toggleSimilarImageSelection(selected, group!, 5)).toEqual(selected);
    expect(toggleSimilarImageSelection(selected, group!, 2)).toEqual(selected);
    expect(
        suggestedSimilarImageSelection(
            [group!],
            new Map([[group!.id, new Set([1, 2, 3, 5])]]),
        ),
    ).toEqual(new Set([3]));
    const plan = planSimilarImageRemoval(1, [group!], selected, collections);
    expect(plan.trash.map(({ id }) => id)).toEqual([3, 4]);
    expect(plan.replacements[0]!.retained).toHaveLength(6);
    expect(
        orderSimilarImageItems([source], "best")[0]!.reviewReasons,
    ).toContain("aspect");
});

test("downsized only hides groups with no eligible reduction and preserves metadata warnings", () => {
    const original = file(1, 1, 500);
    const copy = file(2, 1);
    original.pubMagicMetadata = {
        data: { w: 4000, h: 3000 },
    } as EnteFile["pubMagicMetadata"];
    copy.pubMagicMetadata = {
        data: { w: 2828, h: 2122 },
    } as EnteFile["pubMagicMetadata"];
    const filter = () =>
        orderSimilarImageItems(
            [rank([original, copy])],
            "best",
            undefined,
            true,
        );
    expect(filter()).toEqual([]);
    copy.pubMagicMetadata!.data.h = 2121;
    expect(suggestedSimilarImageSelection(filter())).toEqual(new Set([2]));
    copy.pubMagicMetadata!.data.w = 1080;
    copy.pubMagicMetadata!.data.h = 1080;
    expect(filter()).toEqual([]);
    copy.pubMagicMetadata!.data.h = 810;
    copy.pubMagicMetadata!.data.caption = "Trip";
    const groups = filter();
    expect(groups[0]!.reviewReasons).toEqual(["caption"]);
    expect(suggestedSimilarImageSelection(groups)).toEqual(new Set());
    expect(toggleSimilarImageSelection(new Set(), groups[0]!, 2)).toEqual(
        new Set([2]),
    );
});

test("the Thailand Facebook copy qualifies at 49.6% of the original pixel count", () => {
    const original = file(1, 1, 2112675);
    original.metadata.title = "IMG_2712.JPG";
    original.pubMagicMetadata = {
        data: { w: 1704, h: 2272, dateTime: "2006-03-17T05:03:05.000" },
    } as EnteFile["pubMagicMetadata"];
    const copy = file(2, 1, 603341);
    copy.metadata.title = "2012_12_27__09_44_30_10100376860770159.jpg";
    copy.metadata.creationTime = Date.parse("2012-12-26T22:44:30Z") * 1000;
    copy.pubMagicMetadata = {
        data: { w: 1200, h: 1600 },
    } as EnteFile["pubMagicMetadata"];
    const groups = orderSimilarImageItems(
        [rank([original, copy])],
        "best",
        undefined,
        true,
    );
    expect(suggestedSimilarImageSelection(groups)).toEqual(new Set([copy.id]));
});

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

test("the Croatia Facebook copy qualifies as downsized with a filename date only", () => {
    const original = file(1, 1, 2525351);
    original.metadata.title = "DSC_0628.jpg";
    original.pubMagicMetadata = {
        data: {
            w: 2592,
            h: 3872,
            dateTime: "2007-10-22T17:04:20.600",
            offsetTime: "+01:00",
        },
    } as EnteFile["pubMagicMetadata"];
    const copy = file(2, 1, 998042);
    copy.metadata.title = "2012_12_27__09_42_30_10100376843170429.jpg";
    copy.metadata.creationTime = Date.parse("2012-12-26T22:42:30Z") * 1000;
    copy.pubMagicMetadata = {
        data: { w: 1371, h: 2048 },
    } as EnteFile["pubMagicMetadata"];
    const groups = orderSimilarImageItems(
        [rank([original, copy])],
        "best",
        undefined,
        true,
    );
    expect(groups[0]!.reviewReasons).toEqual([]);
    expect(suggestedSimilarImageSelection(groups)).toEqual(new Set([2]));
    expect(recordedPhotoDate(copy)).toBeUndefined();
    expect(filenameDate(copy)).toBe(Date.parse("2012-12-27T09:42:30Z"));
    copy.metadata.creationTime += 1000000;
    expect(filenameDate(copy)).toBeUndefined();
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

test("substantial aspect ratio differences require review in either direction", () => {
    const original = file(1, 1, 500);
    const crop = file(2, 1);
    original.pubMagicMetadata = {
        data: { w: 4000, h: 3000 },
    } as EnteFile["pubMagicMetadata"];
    crop.pubMagicMetadata = {
        data: { w: 1080, h: 1080 },
    } as EnteFile["pubMagicMetadata"];
    const group = rank([original, crop]);
    expect(group.reviewReasons).toEqual(["aspect"]);
    expect(matchesReviewFilter(group, "aspect")).toBe(true);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    expect(
        reviewDetails(group.items, new Map(), new Set([original.id]))
            .reviewReasons,
    ).toEqual(["aspect"]);
    const otherSquare = file(3, 3);
    otherSquare.pubMagicMetadata = {
        data: { w: 600, h: 600 },
    } as EnteFile["pubMagicMetadata"];
    expect(
        reviewDetails(
            rank([original, crop, otherSquare]).items,
            new Map(),
            new Set([crop.id]),
        ).reviewReasons,
    ).toEqual([]);
});

test("aspect ratio warnings allow resizing and rounding and require known dimensions", () => {
    const original = file(1, 1, 500);
    const copy = file(2, 1);
    original.pubMagicMetadata = {
        data: { w: 4000, h: 3000 },
    } as EnteFile["pubMagicMetadata"];
    for (const [w, h] of [
        [1080, 811],
        [1080, 810],
        [0, 810],
        [1080, undefined],
    ]) {
        copy.pubMagicMetadata = {
            data: { w, h },
        } as EnteFile["pubMagicMetadata"];
        expect(rank([original, copy]).reviewReasons).toEqual([]);
    }
    copy.pubMagicMetadata = {
        data: { w: 1080, h: 720 },
    } as EnteFile["pubMagicMetadata"];
    expect(rank([original, copy]).reviewReasons).toEqual(["aspect"]);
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

test("standalone DCIM captions do not block selection, even after renaming", () => {
    const keeper = file(1, 1, 500);
    const copy = file(2, 1);
    keeper.metadata.title = "G0150611.JPG";
    copy.metadata.title = "G0150611.jpg";
    keeper.pubMagicMetadata = {
        data: { caption: "DCIM\\100GOPRO\\G0150611.JPG" },
    } as EnteFile["pubMagicMetadata"];
    const original = "C:\\DCIM\\100GOPRO\\G0150611.GPR";
    copy.pubMagicMetadata = {
        data: { caption: original },
    } as EnteFile["pubMagicMetadata"];
    const group = rank([keeper, copy]);
    expect(group.reviewReasons).toEqual([]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set([copy.id]));
    expect(copy.pubMagicMetadata!.data.caption).toBe(original);
    expect(
        reviewDetails(group.items, new Map(), new Set([keeper.id]))
            .reviewReasons,
    ).toEqual([]);

    for (const caption of [
        `First dive: ${original}`,
        `${original} — First dive`,
        "Trip/G0150611.jpg",
    ]) {
        copy.pubMagicMetadata!.data.caption = caption;
        expect(rank([keeper, copy]).reviewReasons).toEqual(["caption"]);
    }
    copy.pubMagicMetadata!.data.caption = original;
    copy.metadata.title = "G0150611-2.jpg";
    expect(rank([keeper, copy]).reviewReasons).toEqual([]);
    copy.pubMagicMetadata!.data.caption = "DCIM/100GOPRO/G0150612.JPG";
    expect(rank([keeper, copy]).reviewReasons).toEqual([]);
});

test("a single location needs review only when the located copy would be removed", () => {
    const copies = [1306791, 1119126, 885113, 885067].map((size, i) =>
        file(i + 1, 1, size),
    );
    for (const entry of copies) {
        entry.metadata.title =
            entry.id === 1 ? "25693409735.jpg" : "IMG_4188.jpg";
        entry.pubMagicMetadata = {
            data: { w: 2272, h: 1704, dateTime: "2006-08-20T18:11:54.000" },
        } as EnteFile["pubMagicMetadata"];
    }
    const located = copies[0]!;
    located.metadata.latitude = 1;
    located.metadata.longitude = 2;
    const group = rank(copies);
    expect(group.items[0]!.file.id).toBe(1);
    expect(group.locatedCount).toBe(1);
    expect(group.reviewReasons).toEqual([]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set([2, 3, 4]));
    expect(
        reviewDetails(group.items, new Map(), new Set([1])).reviewReasons,
    ).toEqual(["location"]);
    const favorite = rank([...copies, file(2, 3, 1119126)]);
    expect(favorite.reviewReasons).toEqual(["location"]);
    expect(suggestedSimilarImageSelection([favorite])).toEqual(new Set());
    const other = copies[1]!;
    other.pubMagicMetadata!.data.lat = 1;
    other.pubMagicMetadata!.data.long = 2;
    expect(rank([located, other]).reviewReasons).toEqual([]);
    other.pubMagicMetadata!.data.long = 3;
    expect(rank([located, other]).reviewReasons).toEqual(["location"]);
    expect(rank(copies.slice(2)).reviewReasons).toEqual([]);
});

test("nearby GPS coordinates match across rounding boundaries, but distinct locations need review", () => {
    const keeper = file(1, 1, 500);
    const copy = file(2, 1);
    keeper.metadata.latitude = 51.497638888888886;
    keeper.metadata.longitude = -9.316105555555556;
    copy.metadata.latitude = 51.497639472222225;
    copy.metadata.longitude = -9.316105166666667;
    const group = rank([keeper, copy]);
    expect(group.reviewReasons).toEqual([]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set([2]));
    copy.metadata.latitude += 0.0003;
    expect(rank([keeper, copy]).reviewReasons).toEqual(["location"]);
});

test("GPS drift of 28.6 metres between nearby shots preserves the location", () => {
    const keeper = file(1, 1, 500);
    const copy = file(2, 1);
    keeper.metadata.latitude = -45.0279975;
    keeper.metadata.longitude = 168.01104222222222;
    copy.metadata.latitude = -45.02825;
    copy.metadata.longitude = 168.0111122222222;
    const group = rank([keeper, copy]);
    expect(group.reviewReasons).toEqual([]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set([2]));
    expect(
        reviewDetails(group.items, new Map(), new Set([1])).reviewReasons,
    ).toEqual([]);
    copy.metadata.latitude = -45.02827;
    expect(rank([keeper, copy]).reviewReasons).toEqual(["location"]);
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

const removalFixture = () => {
    const sharedAlbum = album(4, 2);
    sharedAlbum.sharees = [{ id: 1, role: "COLLABORATOR" }];
    const albums = [...collections.slice(0, 3), sharedAlbum, album(5)];
    const originals = [
        file(1, 1),
        file(2, 1),
        file(2, 4),
        file(2, 5),
        file(3, 1),
        file(3, 5),
        file(3, 3),
        file(4, 1),
    ];
    const items = [
        ...similarImagesSnapshot(1, albums, originals, new Set()).values(),
    ];
    const group = {
        id: 1,
        items,
        tier: "close",
        furthestDistance: 0,
        totalSize: 400,
        newest: 4000,
    } satisfies SimilarImageGroup;
    const selected = new Set([2, 3]);
    const plan = planSimilarImageRemoval(1, [group], selected, albums);
    const sync = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    savedCollections.mockResolvedValue(albums);
    savedFiles.mockResolvedValue(originals);
    savedTrash.mockResolvedValue(new Set());
    moveToTrash.mockReset();
    addToCollection.mockReset();
    return { albums, originals, group, plan, sync };
};

test("replaces checked copies in all missing albums before trashing from owned sources", async () => {
    const { albums, originals, plan, sync } = removalFixture();
    expect(plan.sharedAlbums).toEqual(new Set([4]));
    expect(plan.additions.size).toBe(2);
    expect(plan.additions.has(3)).toBe(false);
    expect(plan.trash.map((f) => [f.id, f.collectionID])).toEqual([
        [2, 1],
        [3, 1],
    ]);
    addToCollection.mockImplementation(
        (album: Collection, files: EnteFile[]) => {
            originals.push(
                ...files.map((f) => ({ ...f, collectionID: album.id })),
            );
        },
    );
    moveToTrash.mockImplementation(() =>
        savedTrash.mockResolvedValue(new Set([2, 3])),
    );
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("success");
    expect(addToCollection).toHaveBeenCalledTimes(2);
    for (const id of [4, 5])
        expect(addToCollection).toHaveBeenCalledWith(
            albums.find((a) => a.id === id),
            [originals[0], originals[7]],
        );
    expect(moveToTrash).toHaveBeenCalledExactlyOnceWith([
        originals[1],
        originals[4],
    ]);
    expect(addToCollection.mock.invocationCallOrder[1]).toBeLessThan(
        moveToTrash.mock.invocationCallOrder[0]!,
    );
    expect(sync).toHaveBeenCalledTimes(3);
});

test("existing retained memberships cover the album and invalid or overlapping groups are refused", () => {
    const { albums, group } = removalFixture();
    const plan = planSimilarImageRemoval(1, [group], new Set([1, 3]), albums);
    expect(plan.additions.has(3)).toBe(false);
    expect(plan.additions.has(5)).toBe(false);
    expect(() =>
        planSimilarImageRemoval(1, [group], new Set([1, 2, 3, 4]), albums),
    ).toThrow();
    expect(() =>
        planSimilarImageRemoval(1, [group], new Set([1, 99]), albums),
    ).toThrow();
    expect(() =>
        planSimilarImageRemoval(1, [group, group], new Set([1]), albums),
    ).toThrow();
});

test("a changed membership, hidden keeper or lost shared album permission stops all writes", async () => {
    const { albums, originals, plan, sync } = removalFixture();
    savedFiles.mockResolvedValue([...originals, file(2, 3)]);
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("changed");
    savedFiles.mockResolvedValue([...originals, file(1, 2)]);
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("changed");
    savedFiles.mockResolvedValue(originals);
    albums[3]!.sharees[0]!.role = "VIEWER";
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("permission");
    expect(addToCollection).not.toHaveBeenCalled();
    expect(moveToTrash).not.toHaveBeenCalled();
});

test("a failed album batch or missing replacement never reaches Trash", async () => {
    const { plan, sync } = removalFixture();
    addToCollection
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Album write failed"));
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("albums");
    expect(sync).toHaveBeenCalledTimes(2);
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("albums");
    expect(moveToTrash).not.toHaveBeenCalled();
});

test("a partial trash result requires review and an offline preflight prevents writes", async () => {
    const { albums, group, sync } = removalFixture();
    const plan = planSimilarImageRemoval(1, [group], new Set([4]), albums);
    sync.mockRejectedValueOnce(new Error("Offline"));
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("sync");
    expect(moveToTrash).not.toHaveBeenCalled();
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("trash");
    expect(moveToTrash).toHaveBeenCalledTimes(1);
    expect(addToCollection).not.toHaveBeenCalled();
});

test("one missing replacement among several retained photos blocks trash", async () => {
    const { originals, plan, sync } = removalFixture();
    addToCollection.mockImplementation(
        (album: Collection, files: EnteFile[]) => {
            originals.push({ ...files[0]!, collectionID: album.id });
        },
    );
    expect(await executeSimilarImageRemoval(plan, sync)).toBe("albums");
    expect(moveToTrash).not.toHaveBeenCalled();
});

test("protect a Live Photo unless a retained copy preserves its motion clip", () => {
    const still = file(1, 1, 500);
    const live = file(2, 1, 100, 1, FileType.livePhoto);
    live.metadata.hash = "image:clip";
    const group = rank([still, live]);
    expect(group.reviewReasons).toEqual(["live"]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    const favorite = file(3, 3, 200, 1, FileType.livePhoto);
    favorite.metadata.videoHash = "clip";
    expect(rank([still, live, favorite]).reviewReasons).toEqual([]);
    favorite.metadata.videoHash = "other";
    expect(rank([still, live, favorite]).reviewReasons).toEqual(["live"]);
    live.metadata.hash = undefined;
    expect(rank([still, live, favorite]).reviewReasons).toEqual(["live"]);
});

test("a matching iOS export clock corroborates the higher-resolution camera copy", () => {
    const camera = file(1, 1, 7751066);
    const copy = file(2, 1, 1888312);
    const metadata = {
        dateTime: "2025-04-22T10:52:22.000",
        cameraMake: "SONY",
        cameraModel: "ILCE-7CM2",
    };
    camera.metadata.title = "DSC02483.jpg";
    camera.metadata.creationTime = Date.parse("2025-04-22T00:52:22Z") * 1000;
    camera.pubMagicMetadata = {
        data: { ...metadata, w: 6784, h: 4523 },
    } as EnteFile["pubMagicMetadata"];
    copy.metadata.title = "20250422_005222580_iOS.jpg";
    copy.metadata.creationTime = Date.parse("2025-04-22T10:52:22Z") * 1000;
    copy.pubMagicMetadata = {
        data: { ...metadata, w: 4898, h: 3266, offsetTime: "+00:00" },
    } as EnteFile["pubMagicMetadata"];
    const group = rank([copy, camera]);
    expect(group.reviewReasons).toEqual([]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set([copy.id]));

    // The saved date alone cannot establish which clock is correct.
    copy.metadata.title = "renamed.jpg";
    expect(rank([camera, copy]).reviewReasons).toEqual(["offset"]);
    expect(rank([camera, copy]).missingOffset).toBe(true);
    copy.metadata.title = "20250422_005223580_iOS.jpg";
    expect(rank([camera, copy]).reviewReasons).toEqual(["offset"]);
    copy.metadata.title = "20250422_005222580_iOS.jpg";
    const cameraData = camera.pubMagicMetadata!.data;
    cameraData.offsetTime = "+10:00";
    expect(rank([camera, copy]).reviewReasons).toEqual(["offset"]);
    expect(rank([camera, copy]).missingOffset).toBe(false);
    cameraData.offsetTime = undefined;
    cameraData.cameraModel = undefined;
    expect(rank([camera, copy]).reviewReasons).toEqual(["offset", "camera"]);
});

test("the GoPro export still needs review when its filename clock is one hour ahead", () => {
    const camera = file(1, 1, 4788370);
    const copy = file(2, 1, 3015626);
    const data = {
        dateTime: "2021-11-15T06:42:06.000",
        cameraMake: "GoPro",
        cameraModel: "HERO10 Black",
        w: 3897,
        h: 2923,
    };
    camera.metadata.title = "GOPR0363.jpg";
    camera.metadata.creationTime = Date.parse("2021-11-14T19:42:06Z") * 1000;
    camera.pubMagicMetadata = { data } as EnteFile["pubMagicMetadata"];
    copy.metadata.title = "20211114_204206000_iOS.jpg";
    copy.metadata.creationTime = Date.parse("2021-11-15T06:42:06Z") * 1000;
    copy.pubMagicMetadata = {
        data: { ...data, offsetTime: "+00:00" },
    } as EnteFile["pubMagicMetadata"];
    const group = rank([camera, copy]);
    expect(group.reviewReasons).toEqual(["offset"]);
    expect(group.missingOffset).toBe(true);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
});

test("check saved edits, offsets and camera details against all retained copies", () => {
    const keeper = file(1, 1, 500);
    const other = file(2, 1);
    const dateTime = "2006-08-20T18:11:54.000";
    keeper.pubMagicMetadata = {
        data: { dateTime, w: 200, h: 200 },
    } as EnteFile["pubMagicMetadata"];
    other.pubMagicMetadata = {
        data: {
            dateTime,
            editedTime: 1156061514000000,
            editedName: "Holiday.jpg",
            offsetTime: "+10:00",
            cameraMake: "Canon",
            cameraModel: "IXUS",
        },
    } as EnteFile["pubMagicMetadata"];
    const group = rank([keeper, other]);
    expect(group.reviewReasons).toEqual([
        "edited_name",
        "edited_date",
        "offset",
        "camera",
    ]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    const favorite = file(3, 3);
    favorite.pubMagicMetadata = other.pubMagicMetadata;
    expect(rank([keeper, other, favorite]).reviewReasons).toEqual([]);
    favorite.pubMagicMetadata = {
        data: {
            ...other.pubMagicMetadata!.data,
            offsetTime: "+09:00",
            cameraModel: "Other",
        },
    } as EnteFile["pubMagicMetadata"];
    expect(rank([keeper, other, favorite]).reviewReasons).toEqual([
        "offset",
        "camera",
    ]);
    expect(
        reviewDetails(group.items, new Map(), new Set([1])).reviewReasons,
    ).toEqual([]);
});

test("named person assignments are compared by identity and manual choices can change the risk", () => {
    const people = namedPeopleByFile([
        { id: "a", name: "Sam", fileIDs: [1, 2] },
        { id: "b", name: "Sam", fileIDs: [2, 3] },
        { id: "c", name: undefined, fileIDs: [2] },
        { id: "d", name: " Alex ", fileIDs: [2] },
    ]);
    const group = rank([file(1, 1, 500), file(2, 1)], people);
    expect(group.reviewReasons).toEqual(["people"]);
    expect(group.missingPeople).toEqual([
        { fileID: 2, fileName: "Photo 2", names: ["Sam", "Alex"] },
    ]);
    expect(
        rank([file(1, 3, 500), file(2, 1), file(3, 3)], people).missingPeople,
    ).toEqual([{ fileID: 2, fileName: "Photo 2", names: ["Alex"] }]);
    const manual = reviewDetails(group.items, people, new Set([1]));
    expect(manual.reviewReasons).toEqual([]);
    expect(manual.missingPeople).toEqual([]);
});

test("Sony RAW frames 198 ms apart flag a bracket and date difference, with matching UTC offsets", () => {
    const frames = [309, 507].map((ms, index) => {
        const entry = file(index + 1, 1);
        entry.metadata.title = `DSC0306${index + 1}.ARW`;
        entry.metadata.creationTime = (1759724348000 + ms) * 1000;
        entry.metadata.hash = String(index);
        entry.pubMagicMetadata = {
            data: {
                dateTime: `2025-10-06T14:19:08.${ms}`,
                offsetTime: "+10:00",
                cameraMake: "SONY",
                cameraModel: "ILCE-7CM2",
            },
        } as EnteFile["pubMagicMetadata"];
        return entry;
    });
    const group = rank(frames);
    expect(group.reviewReasons).toEqual(["bracket", "conflict"]);
    expect(group.dateSpanMs).toBe(198);
    expect(group.missingOffset).toBe(false);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    expect(
        reviewDetails(group.items, new Map(), new Set([1])).reviewReasons,
    ).toEqual(["bracket", "conflict"]);
    const [first, second] = frames;
    second!.metadata.creationTime = first!.metadata.creationTime + 1000000;
    expect(rank(frames).reviewReasons).toContain("bracket");
    second!.metadata.creationTime++;
    expect(rank(frames).reviewReasons).toEqual(["conflict"]);
    second!.metadata.creationTime = first!.metadata.creationTime + 198000;
    second!.pubMagicMetadata!.data.cameraModel = "Other";
    expect(rank(frames).reviewReasons).not.toContain("bracket");
});

test("repeated RAW frame numbers preserve distinct hashes in either copy order", () => {
    for (const hashes of [
        ["A", "B", "B"],
        ["B", "A", "B"],
    ]) {
        const frames = hashes.map((hash, index) => {
            const entry = file(index + 1, 1);
            entry.metadata.title =
                index === 2 ? "DSC02223.ARW" : "DSC02221.ARW";
            entry.metadata.creationTime = 1745121558000000;
            entry.metadata.hash = hash;
            return entry;
        });
        const group = rank(frames);
        expect(group.reviewReasons).toEqual(["bracket"]);
        expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    }
});

test("same-time RAW frames up to two numbers apart with distinct hashes need review regardless of order", () => {
    const frames = [2221, 2223, 2222].map((number, index) => {
        const entry = file(index + 1, 1);
        entry.metadata.title = `DSC0${number}.ARW`;
        entry.metadata.creationTime = 1745121558000000;
        entry.metadata.hash = String(number);
        return entry;
    });
    const group = rank(frames);
    expect(group.reviewReasons).toEqual(["bracket"]);
    expect(suggestedSimilarImageSelection([group])).toEqual(new Set());
    expect(similarImageSelectionSummary([group], new Set([2, 3]))).toEqual({
        count: 2,
        size: 200,
        groupCount: 1,
    });
    for (const pair of [
        frames.slice(0, 2),
        frames.slice(1),
        [frames[0]!, frames[2]!],
    ]) {
        const match = rank(pair);
        expect(match.reviewReasons).toEqual(["bracket"]);
        expect(suggestedSimilarImageSelection([match])).toEqual(new Set());
    }
    frames[1]!.metadata.title = "DSC02224.ARW";
    expect(rank(frames.slice(0, 2)).reviewReasons).toEqual([]);
    const [first, , next] = frames;
    next!.metadata.hash = first!.metadata.hash;
    expect(rank([first!, next!]).reviewReasons).toEqual([]);
    next!.metadata.hash = "different";
    next!.metadata.creationTime += 1000001;
    expect(rank([first!, next!]).reviewReasons).toEqual([]);
    next!.metadata.creationTime = first!.metadata.creationTime;
    next!.metadata.title = "DSC02222.jpg";
    expect(rank([first!, next!]).reviewReasons).toEqual([]);
});

test("Select suggested bypasses only the filtered warning for visible groups", () => {
    const keeper = file(1, 1, 500);
    const copy = file(2, 1);
    keeper.pubMagicMetadata = {
        data: { dateTime: "2020-01-01T12:00:00" },
    } as EnteFile["pubMagicMetadata"];
    copy.pubMagicMetadata = {
        data: { dateTime: "2020-01-02T12:00:00" },
    } as EnteFile["pubMagicMetadata"];
    const favorite = file(3, 3);
    favorite.pubMagicMetadata = keeper.pubMagicMetadata;
    const dates = rank([keeper, file(1, 3), copy, favorite, file(4, 4)]);
    expect(dates.reviewReasons).toEqual(["conflict"]);
    const mixed = {
        ...dates,
        id: 2,
        reviewReasons: ["conflict", "caption"],
    } satisfies SimilarImageGroup;
    const visible = [dates, mixed];
    const previous = new Map([[3, new Set([7])]]);
    expect(suggestedSimilarImageSelection(visible, previous)).toEqual(
        new Set(),
    );
    const overrides = resetSimilarImageSelection(visible, previous, "conflict");
    expect(overrides.get(3)).toEqual(new Set([7]));
    expect(suggestedSimilarImageSelection([dates], overrides)).toEqual(
        new Set([2]),
    );
    expect(suggestedSimilarImageSelection([mixed], overrides)).toEqual(
        new Set(),
    );
    expect(
        reviewDetails(dates.items, new Map(), overrides.get(dates.id))
            .reviewReasons,
    ).toEqual(["conflict"]);
    for (const filter of ["all", "review"] as const) {
        const reset = resetSimilarImageSelection(visible, overrides, filter);
        expect(suggestedSimilarImageSelection(visible, reset)).toEqual(
            new Set(),
        );
    }
    expect(
        suggestedSimilarImageSelection(
            visible,
            resetSimilarImageSelection(visible, overrides),
        ),
    ).toEqual(new Set());
});

test("filtered suggestions keep the downsized-only restriction", () => {
    const group = rank([file(1, 1, 500), file(2, 1), file(3, 1)]);
    group.reviewReasons = ["conflict"];
    group.downsizedIDs = new Set([2]);
    const overrides = resetSimilarImageSelection(
        [group],
        new Map(),
        "conflict",
    );
    expect(suggestedSimilarImageSelection([group], overrides)).toEqual(
        new Set([2]),
    );
});

test("review filters include every matching warning and separate unflagged groups", () => {
    const clean = rank([file(1, 1), file(2, 1)]);
    const flagged: SimilarImageGroup = {
        ...clean,
        reviewReasons: ["bracket", "conflict"],
    };
    expect(matchesReviewFilter(clean, "unflagged")).toBe(true);
    expect(matchesReviewFilter(clean, "review")).toBe(false);
    expect(matchesReviewFilter(flagged, "unflagged")).toBe(false);
    expect(matchesReviewFilter(flagged, "review")).toBe(true);
    expect(matchesReviewFilter(flagged, "bracket")).toBe(true);
    expect(matchesReviewFilter(flagged, "conflict")).toBe(true);
    expect(matchesReviewFilter(flagged, "location")).toBe(false);
    expect(matchesReviewFilter(flagged, "all")).toBe(true);
});

test("only this warning excludes groups with additional warnings", () => {
    const clean = rank([file(1, 1), file(2, 1)]);
    const dates: SimilarImageGroup = { ...clean, reviewReasons: ["conflict"] };
    const mixed: SimilarImageGroup = {
        ...clean,
        reviewReasons: ["conflict", "location"],
    };
    expect(matchesReviewFilter(dates, "conflict", true)).toBe(true);
    expect(matchesReviewFilter(mixed, "conflict", true)).toBe(false);
    expect(matchesReviewFilter(mixed, "location", true)).toBe(false);
    expect(matchesReviewFilter(mixed, "review", true)).toBe(true);
    expect(matchesReviewFilter(clean, "unflagged", true)).toBe(true);
});
