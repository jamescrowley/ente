import type { EnteFile } from "ente-media/file";
import {
    _clusterFaces,
    collectClusterFaceMetas,
    reconcileClusters,
    type ClusterFaceMeta,
} from "ente-new/photos/services/ml/cluster";
import { saveFaceClusters } from "ente-new/photos/services/ml/db";
import type { FaceIndex } from "ente-new/photos/services/ml/face";
import {
    savedCGroups,
    type CGroup,
} from "ente-new/photos/services/user-entity";
import { describe, expect, it, vi } from "vitest";

vi.mock("ente-new/photos/services/user-entity", () => ({
    pullUserEntities: vi.fn(),
    savedCGroups: vi.fn().mockResolvedValue([]),
    updateOrCreateUserEntities: vi.fn(),
}));

const mockSavedFaceClusters = vi
    .fn<() => Promise<unknown[]>>()
    .mockResolvedValue([]);

vi.mock("ente-new/photos/services/ml/db", () => ({
    savedFaceClusters: () => mockSavedFaceClusters(),
    saveFaceClusters: vi.fn(),
}));

const straightDetection = {
    box: { x: 0, y: 0, width: 0.2, height: 0.2 },
    landmarks: [
        { x: 0.3, y: 0.3 }, // left eye
        { x: 0.7, y: 0.3 }, // right eye
        { x: 0.5, y: 0.5 }, // nose
        { x: 0.35, y: 0.75 }, // left mouth
        { x: 0.65, y: 0.75 }, // right mouth
    ],
};

const makeFile = (id: number, creationTime: number): EnteFile =>
    ({ id, metadata: { creationTime } }) as EnteFile;

describe("ML face clustering memory-bounded loading", () => {
    it("collectClusterFaceMetas filters low-quality faces and omits embeddings", () => {
        const metas: ClusterFaceMeta[] = [];
        const faceIndex: FaceIndex = {
            width: 100,
            height: 100,
            faces: [
                {
                    faceID: "1_0",
                    detection: straightDetection,
                    score: 0.9,
                    blur: 100,
                    embedding: [1, 0, 0],
                },
                {
                    faceID: "1_1",
                    detection: straightDetection,
                    score: 0.7, // below 0.8
                    blur: 100,
                    embedding: [0, 1, 0],
                },
                {
                    faceID: "1_2",
                    detection: straightDetection,
                    score: 0.9,
                    blur: 5, // below 10
                    embedding: [0, 0, 1],
                },
            ],
        };

        collectClusterFaceMetas(faceIndex, metas);

        expect(metas).toEqual([{ faceID: "1_0", isBadFace: false }]);
        expect("embedding" in metas[0]!).toBe(false);
    });

    it("removes assigned faces from local groups while keeping other faces in the same photos", async () => {
        const faces = ["1_0", "2_0", "3_0", "4_0", "5_0", "6_0"];
        const named = { id: "named", faces };
        const person = {
            id: "person",
            updatedAt: 1,
            data: { assigned: [named], rejectedFaceIDs: ["1_1"] },
        } as CGroup;
        vi.mocked(savedCGroups)
            .mockResolvedValueOnce([person])
            .mockResolvedValueOnce([person]);
        mockSavedFaceClusters.mockResolvedValueOnce([
            { id: "duplicate", faces: faces.slice() },
            { id: "mixed", faces: ["1_0", "1_1", "2_1"] },
        ]);
        const load = vi.fn();
        const { clusters, modifiedClusterIDs } = await _clusterFaces(
            [...faces, "1_1", "2_1"].map((faceID) => ({
                faceID,
                isBadFace: false,
            })),
            faces.map((_, i) => makeFile(i + 1, i)),
            load,
            vi.fn(),
            "ml-sync",
        );
        await reconcileClusters(clusters, modifiedClusterIDs, "test-key");

        expect(load).not.toHaveBeenCalled();
        expect(modifiedClusterIDs.size).toBe(0);
        expect(saveFaceClusters).toHaveBeenLastCalledWith([
            { id: "mixed", faces: ["1_1", "2_1"] },
        ]);
    });

    it("skips loading embeddings when all faces are already clustered", async () => {
        mockSavedFaceClusters.mockResolvedValueOnce([
            { id: "cluster_existing", faces: ["1_0", "2_0"] },
        ]);
        const loadFaceIndexesForFileIDs = vi.fn();

        const { clusters, modifiedClusterIDs } = await _clusterFaces(
            [
                { faceID: "1_0", isBadFace: false },
                { faceID: "2_0", isBadFace: false },
            ],
            [makeFile(1, 100), makeFile(2, 200)],
            loadFaceIndexesForFileIDs,
            vi.fn(),
            "ml-sync",
        );

        expect(loadFaceIndexesForFileIDs).not.toHaveBeenCalled();
        expect(clusters).toEqual([
            { id: "cluster_existing", faces: ["1_0", "2_0"] },
        ]);
        expect(modifiedClusterIDs.size).toBe(0);
    });

    it("loads embeddings on demand only for windows with unclustered faces", async () => {
        mockSavedFaceClusters.mockResolvedValueOnce([
            { id: "cluster_existing", faces: ["1_0"] },
        ]);

        const loadFaceIndexesForFileIDs = vi
            .fn<(fileIDs: Set<number>) => Promise<FaceIndex[]>>()
            .mockImplementation((fileIDs: Set<number>) => {
                const results: FaceIndex[] = [];
                for (const id of fileIDs) {
                    results.push({
                        width: 100,
                        height: 100,
                        faces: [
                            {
                                faceID: `${id}_0`,
                                detection: straightDetection,
                                score: 0.95,
                                blur: 250,
                                embedding: [1, 0, 0],
                            },
                        ],
                    });
                }
                return Promise.resolve(results);
            });

        const { clusters, modifiedClusterIDs } = await _clusterFaces(
            [
                { faceID: "1_0", isBadFace: false },
                { faceID: "2_0", isBadFace: false },
            ],
            [makeFile(1, 100), makeFile(2, 200)],
            loadFaceIndexesForFileIDs,
            vi.fn(),
            "ml-sync",
        );

        expect(loadFaceIndexesForFileIDs).toHaveBeenCalledTimes(1);
        expect(loadFaceIndexesForFileIDs).toHaveBeenCalledWith(new Set([1, 2]));
        expect(clusters).toEqual([
            { id: "cluster_existing", faces: ["1_0", "2_0"] },
        ]);
        expect(modifiedClusterIDs.has("cluster_existing")).toBe(true);
    });
});
