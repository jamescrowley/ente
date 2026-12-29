// Run after `tsc` with ENTE_PHOTOS_NAPI pointing at the compiled native addon:
// npm exec -- electron scripts/test-similar-images.js
// This uses a hidden, disposable Electron window and only synthetic embeddings.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

if (process.type === "utility") {
    const { expose } = require("comlink");
    const {
        createSimilarImagesScanner,
    } = require("../app/main/services/similar-images");
    const { messagePortMainEndpoint } = require("../app/main/utils/comlink");
    process.parentPort.once("message", ({ data, ports }) => {
        const { prepare, dispose, ...scanner } = createSimilarImagesScanner(
            () => require(data.addon),
            data.scratch,
        );
        prepare();
        ports[0].on("close", dispose);
        expose(
            { ...scanner, peakRssKiB: () => process.resourceUsage().maxRSS },
            messagePortMainEndpoint(ports[0]),
        );
    });
} else {
    const {
        app,
        BrowserWindow,
        ipcMain,
        MessageChannelMain,
        utilityProcess,
    } = require("electron");
    const addon = process.env.ENTE_PHOTOS_NAPI;
    if (!addon || !path.isAbsolute(addon))
        throw new Error("Set ENTE_PHOTOS_NAPI to the absolute addon path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ente-similar-ipc-"));
    const scratch = path.join(root, "scratch");
    fs.mkdirSync(path.join(scratch, "abandoned"), { recursive: true });
    app.setPath("userData", root);
    fs.copyFileSync(require.resolve("comlink"), path.join(root, "comlink.js"));
    fs.writeFileSync(
        path.join(root, "index.html"),
        `<!doctype html><script>
        const { ipcRenderer } = require('electron');
        ipcRenderer.once('scan-port', (event) => {
            const worker = new Worker('./worker.js');
            worker.onmessage = ({ data }) => ipcRenderer.send('scan-result', data);
            worker.onerror = (event) => ipcRenderer.send('scan-result', {error: event.message});
            worker.postMessage(event.ports[0], [event.ports[0]]);
        });
    </script>`,
    );
    fs.writeFileSync(
        path.join(root, "worker.js"),
        `importScripts('./comlink.js');
        onmessage = async ({ data: port }) => {
            const scanner = Comlink.wrap(port);
            const vector = (base, distance) => {
                const values = new Float32Array(512);
                values[base] = 1-distance;
                values[base+1] = Math.sqrt(1-(1-distance)**2);
                return values;
            };
            const unit = (seed) => {
                const values = new Float32Array(512);
                let norm = 0;
                for (let i = 0; i < values.length; i++) {
                    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
                    values[i] = seed / 2147483648;
                    norm += values[i] * values[i];
                }
                norm = Math.sqrt(norm);
                for (let i = 0; i < values.length; i++) values[i] /= norm;
                return values;
            };
            const clustered = (id) => {
                const center = unit(1 + Math.imul(Math.floor(id/120), 0x9e3779b9));
                const noise = unit(1 + Math.imul(id, 0x85ebca6b));
                const weight = [0.01,0.03,0.1,0.16][id%4];
                for (let i=0;i<center.length;i++) center[i]+=weight*noise[i];
                return center;
            };
            const batch = (fileIDs, vectors) => {
                const embeddings = new Float32Array(fileIDs.length * 512);
                vectors.forEach((v, i) => embeddings.set(v, i * 512));
                return {fileIDs, embeddings};
            };
            try {
                await scanner.beginSimilarImagesScan('cancel');
                await scanner.cancelSimilarImagesScan('cancel');
                await scanner.beginSimilarImagesScan('fixture');
                const rows = batch([1, 2, 3, 4, 5, 6], [vector(0,0),vector(0,0.0003),vector(10,0),vector(10,0.015),vector(20,0),vector(20,0.03)]);
                await scanner.addSimilarImagesBatch('fixture', rows);
                const detached = rows.embeddings.byteLength === 0;
                const groups = await scanner.finishSimilarImagesScan('fixture', [1,2,3,4,5,6].map(fileId => ({fileId, createdAtMicros: 100-fileId})), []);
                await scanner.beginSimilarImagesScan('lookup');
                await scanner.addSimilarImagesBatch('lookup', batch([1,2,3,4], [vector(0,0),vector(0,0.0003),vector(0,0.015),vector(10,0)]));
                const lookup = await scanner.finishSimilarImagesScan('lookup', [], [], 1);
                await scanner.beginSimilarImagesScan('cancel-finish');
                const pendingIDs = Array.from({length: 1000}, (_,i)=>i+1);
                await scanner.addSimilarImagesBatch('cancel-finish',batch(pendingIDs,pendingIDs.map(clustered)));
                const pending = scanner.finishSimilarImagesScan('cancel-finish',pendingIDs.map(fileId=>({fileId,createdAtMicros:fileId})),[]).then(()=>false,()=>true);
                await scanner.cancelSimilarImagesScan('cancel-finish');
                const cancelled = await pending;
                await scanner.beginSimilarImagesScan('benchmark');
                const count = ${Number(process.env.SIMILAR_IMAGES_BENCH_COUNT ?? 10000)};
                const candidates = [];
                let ingestionMs = 0;
                for (let first = 0; first < count; first += 1000) {
                    const fileIDs = Array.from({length: Math.min(count-first,1000)},(_,i)=>first+i+10);
                    const rows = batch(fileIDs,fileIDs.map(clustered));
                    candidates.push(...fileIDs.map(fileId=>({fileId,createdAtMicros:fileId})));
                    const start=performance.now();
                    await scanner.addSimilarImagesBatch('benchmark',rows);
                    ingestionMs += performance.now()-start;
                }
                const start=performance.now();
                const found=await scanner.finishSimilarImagesScan('benchmark',candidates,[]);
                const finishMs = performance.now()-start;
                const utilityPeakRssKiB = await scanner.peakRssKiB();
                await scanner.beginSimilarImagesScan('port-close');
                await scanner.addSimilarImagesBatch('port-close',batch([1],[vector(0,0)]));
                port.close();
                postMessage({detached, cancelled, groups, lookup, benchmark:{count,ingestionMs,finishMs,utilityPeakRssKiB,groups:found.length}});
            } catch (error) { postMessage({error: String(error)}); }
        };`,
    );
    let child;
    const run = async () => {
        await app.whenReady();
        const window = new BrowserWindow({
            show: false,
            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
                sandbox: false,
            },
        });
        const { port1, port2 } = new MessageChannelMain();
        child = utilityProcess.fork(__filename, [], { stdio: "pipe" });
        child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
        child.postMessage({ addon, scratch }, [port1]);
        await window.loadFile(path.join(root, "index.html"));
        const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error("Scan IPC test timed out")),
                120000,
            );
            ipcMain.once("scan-result", (_, value) => {
                clearTimeout(timer);
                resolve(value);
            });
            child.once("exit", (code) => {
                clearTimeout(timer);
                reject(new Error(`Utility process exited ${code}`));
            });
            window.webContents.postMessage("scan-port", undefined, [port2]);
        });
        assert.equal(result.error, undefined);
        assert.equal(result.detached, false);
        assert.equal(result.cancelled, true);
        assert.deepEqual(result.lookup.map(({ fileIds }) => fileIds), [[1, 2, 3]]);
        assert.deepEqual(
            result.groups.map(({ fileIds, tier }) => [fileIds, tier]),
            [
                [[2, 1], "close"],
                [[4, 3], "similar"],
                [[6, 5], "related"],
            ],
        );
        // The real MessagePortMain close event must dispose the unfinished scan.
        for (let i = 0; i < 100 && fs.readdirSync(scratch).length; i++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.deepEqual(fs.readdirSync(scratch), []);
        console.log(JSON.stringify(result));
        window.destroy();
    };
    run().then(
        () => {
            child?.kill();
            fs.rmSync(root, { recursive: true, force: true });
            app.exit(0);
        },
        (error) => {
            console.error(error);
            child?.kill();
            fs.rmSync(root, { recursive: true, force: true });
            app.exit(1);
        },
    );
}
