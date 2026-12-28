// Run against a built addon with ENTE_PHOTOS_NAPI=/absolute/path/to/addon.node.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { SimilarImagesIndex } = require(process.env.ENTE_PHOTOS_NAPI);

const embedding = (base, toward, distance = 0) => {
    const values = new Float32Array(512);
    values[base] = 1 - distance;
    values[toward] = Math.sqrt(1 - (1 - distance) ** 2);
    return values;
};

const withScratch = async (fn) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "similar-images-test-"));
    try {
        await fn(root);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
};

for (const exact of [true, false]) {
    test(`encrypted scan and cleanup (exact=${exact})`, () =>
        withScratch(async (root) => {
            const index = new SimilarImagesIndex(root);
            try {
                index.add([
                    { fileId: 1, embedding: embedding(0, 1) },
                    { fileId: 2, embedding: embedding(0, 1, 0.0003) },
                    { fileId: 3, embedding: embedding(10, 11) },
                ]);
                index.add([
                    { fileId: 4, embedding: embedding(10, 11, 0.015) },
                    { fileId: 5, embedding: embedding(20, 21) },
                    { fileId: 6, embedding: embedding(20, 21, 0.03) },
                    { fileId: 7, embedding: embedding(10, 11, 0.015) },
                    { fileId: 9, embedding: embedding(30, 31) },
                    { fileId: 10, embedding: embedding(30, 31, 0.015) },
                ]);
                const candidates = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 1].map(
                    (fileId, position) => ({
                        fileId,
                        createdAtMicros: 1_700_000_000_000_000 - position,
                        people: [2, 7].includes(fileId) ? ["ada"] : [],
                    }),
                );
                const groups = await index.finish(candidates, 0.04, exact);
                // 7 is a close copy of 4, so close copies take precedence over
                // their other similar neighbor (3), even with different people.
                assert.deepEqual(groups.map(({ fileIds, tier }) => [fileIds, tier]), [
                    [[2, 1], "close"],
                    [[7, 4], "close"],
                    [[6, 5], "related"],
                    [[10, 9], "similar"],
                ]);
                assert(groups.every(({ furthestDistance }) => Number.isFinite(furthestDistance)));
                assert.deepEqual(fs.readdirSync(root), []);
                assert.throws(() => index.add([]), /closed/);
            } finally {
                index.close();
            }
        }));
}

test("cleanup after invalid embeddings or an abandoned scan", () =>
    withScratch(async (root) => {
        const index = new SimilarImagesIndex(root);
        try {
            assert.throws(() => index.add([{ fileId: 1, embedding: new Float32Array(2) }]));
            const invalid = new Float32Array(512);
            invalid[0] = NaN;
            assert.throws(() => index.add([{ fileId: 2, embedding: invalid }]));
        } finally {
            index.close();
        }
        assert.deepEqual(fs.readdirSync(root), []);
        index.close();
    }));

test("synced cgroup faces use shared person conflict and rejection rules", () => {
    const { similarImagePeople } = require(process.env.ENTE_PHOTOS_NAPI);
    const record = (id, updatedAt, data) => ({ id, updatedAt, data: JSON.stringify(data) });
    const assignments = similarImagePeople([
        record("grace", 5, {
            assigned: [{ id: "c2", faces: ["10_a", "14_a"] }, { id: "c3", faces: ["15_a"] }],
        }),
        record("alan", 9, {
            // Ignored/hidden people still take part in face matching.
            name: "(ignored)", isHidden: true,
            assigned: [{ id: "c3", faces: ["16_a"] }],
        }),
        record("ada", 1, {
            assigned: [{ id: "c1", faces: ["10_a", "11_a", "12_a"] }],
            rejectedFaceIDs: ["12_a"],
            manuallyAssigned: [13],
        }),
    ]);
    const byFile = new Map(assignments.map(({ fileId, people }) => [fileId, people]));
    assert.deepEqual(byFile, new Map([
        [10, ["ada"]], [11, ["ada"]], [14, ["grace"]],
        [15, ["alan"]], [16, ["alan"]],
    ]));
});

test("format partitions separate identical copies before choosing seeds", () =>
    withScratch(async (root) => {
        const index = new SimilarImagesIndex(root);
        try {
            const ids = [1, 2, 3, 4, 5];
            index.add(ids.map(fileId => ({ fileId, embedding: embedding(0, 1) })));
            const groups = await index.finish(ids.map(fileId => ({
                fileId, createdAtMicros: fileId, people: [],
                partition: fileId === 5 ? "gif" : fileId % 2 ? "jpg" : "png",
            })), 0.04, false);
            assert.deepEqual(groups.map(group => group.fileIds), [[1, 3], [2, 4]]);
        } finally {
            index.close();
        }
    }));
