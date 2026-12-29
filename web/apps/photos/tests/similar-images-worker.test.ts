import type { ElectronMLWorker } from "ente-base/types/ipc";
import type { LocalCLIPIndex } from "ente-new/photos/services/ml/clip";
import {
    packSimilarImagesBatch,
    runSimilarImagesScan,
    type SimilarImagesProgress,
} from "ente-new/photos/services/ml/similar-images";
import type { CGroup } from "ente-new/photos/services/user-entity";
import { beforeEach, expect, test, vi } from "vitest";

const { savedCLIPIndexesForFileIDs, clipIndexRevision, savedCGroups } =
    vi.hoisted(() => ({
        savedCLIPIndexesForFileIDs:
            vi.fn<(ids: number[]) => Promise<LocalCLIPIndex[]>>(),
        clipIndexRevision: vi.fn<() => number>(),
        savedCGroups: vi.fn<() => Promise<CGroup[]>>(),
    }));
vi.mock("ente-new/photos/services/ml/db", () => ({
    savedCLIPIndexesForFileIDs,
    clipIndexRevision,
}));
vi.mock("ente-new/photos/services/user-entity", () => ({ savedCGroups }));

const embedding = (id: number) =>
    Array.from({ length: 512 }, (_, i) => (i === 0 ? id : 0));
const index = (fileID: number, values = embedding(fileID)) => ({
    fileID,
    embedding: values,
});
const candidates = Array.from({ length: 1001 }, (_, i) => ({
    fileId: i + 1,
    createdAtMicros: i + 1,
}));
const scanner = () => ({
    beginSimilarImagesScan: vi
        .fn<ElectronMLWorker["beginSimilarImagesScan"]>()
        .mockResolvedValue(undefined),
    addSimilarImagesBatch: vi
        .fn<ElectronMLWorker["addSimilarImagesBatch"]>()
        .mockResolvedValue(undefined),
    finishSimilarImagesScan: vi
        .fn<ElectronMLWorker["finishSimilarImagesScan"]>()
        .mockResolvedValue([]),
    cancelSimilarImagesScan: vi
        .fn<ElectronMLWorker["cancelSimilarImagesScan"]>()
        .mockResolvedValue(undefined),
});
beforeEach(() => {
    vi.resetAllMocks();
    clipIndexRevision.mockReturnValue(1);
    savedCGroups.mockResolvedValue([]);
    savedCLIPIndexesForFileIDs.mockImplementation((ids) =>
        Promise.resolve(ids.map((id) => index(id))),
    );
});

test("a single-photo query indexes all pages without reading people or sending grouping metadata", async () => {
    const native = scanner();
    await runSimilarImagesScan(
        native,
        "lookup",
        candidates,
        new AbortController().signal,
        vi.fn(),
        1001,
    );
    expect(native.addSimilarImagesBatch).toHaveBeenCalledTimes(2);
    expect(native.finishSimilarImagesScan).toHaveBeenCalledWith(
        "lookup",
        [],
        [],
        1001,
    );
    expect(savedCGroups).not.toHaveBeenCalled();
    expect(native.cancelSimilarImagesScan).toHaveBeenCalledWith("lookup");
});

test("packs only valid finite, nonzero 512-dimensional vectors", () => {
    const invalid = embedding(3);
    invalid[1] = NaN;
    const overflow = embedding(4);
    overflow[1] = Number.MAX_VALUE;
    const result = packSimilarImagesBatch([
        index(1),
        index(2, []),
        index(3, invalid),
        index(4, overflow),
        index(5, embedding(0)),
        index(6),
    ]);
    expect(result.fileIDs).toEqual([1, 6]);
    expect(result.embeddings).toHaveLength(1024);
    expect(result.embeddings[0]).toBe(1);
    expect(result.embeddings[512]).toBe(6);
});

test("pages the eligible snapshot, tracks coverage, and captures person records once before grouping", async () => {
    const native = scanner();
    savedCGroups.mockResolvedValue([
        {
            id: "ada",
            updatedAt: 100,
            data: {
                assigned: [{ id: "cluster", faces: ["1_a"] }],
                rejectedFaceIDs: [],
                manuallyAssigned: [5],
                isHidden: false,
            },
        },
    ]);
    savedCLIPIndexesForFileIDs.mockImplementation((ids) =>
        Promise.resolve(ids.filter((id) => id !== 10).map((id) => index(id))),
    );
    const progress = vi.fn<(progress: SimilarImagesProgress) => void>();
    const result = await runSimilarImagesScan(
        native,
        "scan",
        candidates,
        new AbortController().signal,
        progress,
    );
    expect(
        savedCLIPIndexesForFileIDs.mock.calls.map(([ids]) => ids.length),
    ).toEqual([1000, 1]);
    expect(
        native.addSimilarImagesBatch.mock.calls.map(
            ([, batch]) => batch.fileIDs.length,
        ),
    ).toEqual([999, 1]);
    const people = native.finishSimilarImagesScan.mock.calls[0]![2];
    expect(JSON.parse(people[0]!.data)).toEqual({
        assigned: [{ id: "cluster", faces: ["1_a"] }],
        rejectedFaceIDs: [],
    });
    expect(result).toEqual({ groups: [], checked: 1000, stale: false });
    expect(progress.mock.calls.map(([p]) => p.phase)).toEqual([
        "reading",
        "reading",
        "grouping",
    ]);
    expect(native.cancelSimilarImagesScan).toHaveBeenCalledExactlyOnceWith(
        "scan",
    );
});

test("marks results stale when the indexed data changes during a scan", async () => {
    const native = scanner();
    native.finishSimilarImagesScan.mockImplementation(() => {
        clipIndexRevision.mockReturnValue(2);
        return Promise.resolve([]);
    });
    const result = await runSimilarImagesScan(
        native,
        "scan",
        candidates.slice(0, 1),
        new AbortController().signal,
        vi.fn(),
    );
    expect(result.stale).toBe(true);
});

test("cancellation stops subsequent pages, never finishes the scan, and disposes it", async () => {
    const native = scanner();
    const controller = new AbortController();
    await expect(
        runSimilarImagesScan(
            native,
            "scan",
            candidates,
            controller.signal,
            () => controller.abort(),
        ),
    ).rejects.toThrow();
    expect(native.addSimilarImagesBatch).toHaveBeenCalledOnce();
    expect(native.finishSimilarImagesScan).not.toHaveBeenCalled();
    expect(native.cancelSimilarImagesScan).toHaveBeenCalledExactlyOnceWith(
        "scan",
    );
});

test("an ingestion failure disposes the index and propagates the error", async () => {
    const native = scanner();
    native.addSimilarImagesBatch.mockRejectedValue(new Error("disk full"));
    await expect(
        runSimilarImagesScan(
            native,
            "scan",
            candidates,
            new AbortController().signal,
            vi.fn(),
        ),
    ).rejects.toThrow("disk full");
    expect(native.finishSimilarImagesScan).not.toHaveBeenCalled();
    expect(native.cancelSimilarImagesScan).toHaveBeenCalledExactlyOnceWith(
        "scan",
    );
});
