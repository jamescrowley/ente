// ENTE_PHOTOS_NAPI=/absolute/path/to/addon.node node similar-images.cjs 10000
const { SimilarImagesIndex } = require(process.env.ENTE_PHOTOS_NAPI);
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const count = Number(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ente-similar-bench-"));

const unit = (seed) => {
    const values = new Float32Array(512);
    let norm = 0;
    for (let i = 0; i < values.length; i++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        values[i] = seed / 2147483648;
        norm += values[i] * values[i];
    }
    norm = Math.sqrt(norm);
    for (let i = 0; i < values.length; i++) values[i] /= norm;
    return values;
};

const embedding = (id) => {
    // Simulate bursts with more qualifying neighbors than the 100-result cap.
    const center = unit(1 + Math.imul(Math.floor(id / 120), 0x9e3779b9));
    const noise = unit(1 + Math.imul(id, 0x85ebca6b));
    const weight = [0.01, 0.03, 0.1, 0.16][id % 4];
    for (let i = 0; i < center.length; i++) center[i] += weight * noise[i];
    return center;
};

const diskBytes = (dir) => {
    try {
        return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
            const file = path.join(dir, entry.name);
            return sum + (entry.isDirectory() ? diskBytes(file) : fs.statSync(file).size);
        }, 0);
    } catch (error) {
        // The asynchronous finish can delete scratch files during sampling.
        if (error.code === "ENOENT") return 0;
        throw error;
    }
};

const run = async () => {
    if (!Number.isSafeInteger(count) || count <= 0) throw Error("Expected a positive photo count");
    const opened = performance.now();
    const index = new SimilarImagesIndex(root);
    const openMs = performance.now() - opened;
    let ingestionMs = 0;
    let longestAddMs = 0;
    let sampledDiskBytes = 0;
    const candidates = [];
    try {
        for (let first = 0; first < count; first += 1000) {
            const rows = [];
            for (let fileId = first + 1; fileId <= Math.min(first + 1000, count); fileId++) {
                rows.push({ fileId, embedding: embedding(fileId) });
                candidates.push({ fileId, createdAtMicros: fileId, people: [] });
            }
            const before = performance.now();
            index.add(rows);
            const elapsed = performance.now() - before;
            ingestionMs += elapsed;
            longestAddMs = Math.max(longestAddMs, elapsed);
            sampledDiskBytes = Math.max(sampledDiskBytes, diskBytes(root));
        }
        const diskTimer = setInterval(() => {
            sampledDiskBytes = Math.max(sampledDiskBytes, diskBytes(root));
        }, 25);
        let ticksWhileFinishing = 0;
        const tickTimer = setInterval(() => ticksWhileFinishing++, 10);
        const before = performance.now();
        try {
            const result = index.finish(candidates, 0.04, false);
            const finishCallMs = performance.now() - before;
            const groups = await result;
            console.log(JSON.stringify({
                count,
                openMs,
                ingestionMs,
                longestAddMs,
                finishCallMs,
                finishMs: performance.now() - before,
                groups: groups.length,
                grouped: groups.reduce((sum, group) => sum + group.fileIds.length, 0),
                maxRssKiB: process.resourceUsage().maxRSS,
                sampledDiskBytes,
                ticksWhileFinishing,
                remainingScratch: fs.readdirSync(root),
            }));
        } finally {
            clearInterval(diskTimer);
            clearInterval(tickTimer);
        }
    } finally {
        index.close();
    }
};

run().finally(() => fs.rmSync(root, { recursive: true, force: true }));
