# Similar images desktop prototype — Stage 1

23 December 2026. Based on upstream `f0d92f3ad843e3155c25217ea1ccd218681ce459`.

## Implementation

- `ente-photos::similar_images::groups_in_index` uses the existing two-pass grouping algorithm with the `VecDb::for_each_stored_search` visitor. It converts each neighbor list to numeric file IDs immediately and searches within the ordered candidate population. The existing `MlStore` entry points keep their index lifecycle and search scopes.
- The Photos N-API addon exposes `SimilarImagesIndex`. Construct it with a caller-owned scratch root, add batches of Float32 CLIP embeddings by file ID, and call `finish(candidates, maxDistance, exact)` once to receive file IDs, furthest distances and tier names. The candidates provide creation times in microseconds and person IDs. `finish` runs the native search and cleanup on an async task. Call `close()` in a `finally` block to dispose of an unfinished index.
- Each scan uses a fresh encrypted `VecDb` with a generated key, default I8 storage and a uniquely named temporary directory. The index is deleted and the directory removed on normal completion or explicit close. The source embeddings remain in the caller's store.

## Baseline and verification

Cargo 1.97.1 rejects the unchanged upstream workspace's inherited `default-features = false` declarations. The failure occurs before compilation. All builds and tests below used a disposable compatibility copy which moved the defaults for `ente-core`, `ente-auth` and `futures-util` to their workspace declarations and explicitly enabled defaults in consumers that previously inherited them. The workspace dependency checker passed and Cargo accepted the existing lockfile with `--locked`. The compatibility changes are independent of this feature.

| Check | Result |
| --- | --- |
| Upstream Photos similarity tests | 25 passed |
| Photos similarity tests with adapter | 27 passed, including exact/approximate parity, encrypted reopen and cutoff checks |
| Existing CLI similar-photo regression tests | 7 passed against local mock servers |
| Native JavaScript calls | 3 passed against a real compiled `.node` addon |
| Native release addon, macOS arm64 | Baseline and prototype built; prototype loaded in Node 24.22.1 |
| Native release addon, macOS x64 | Prototype cross-compiled; verified the Mach-O architecture |
| N-API TypeScript declarations | Generated using the repository's N-API macros and `desktop/scripts/napi.js`; inspected `Float32Array`, `number` file IDs and `Promise<SimilarImageGroup[]>` |
| Rust Clippy | Passed for the Photos and N-API libraries in release mode |
| Linux / Windows addon and full Electron packaging | Pending platform CI |

The parity fixture checks missing embeddings, excluded and repeated candidates, differing person memberships, ordering and all three tiers. The direct I8 index returned identical groups and distances to the Float32-row `MlStore` in both search modes, and the same groups, tiers and distances within `1e-6` against the Int8-row `MlStore` used to represent mobile storage.

Adding `ente-photos` pulls in bundled SQLite through `rusqlite`. The addon dependency graph contains no SQLCipher or OpenSSL features. On arm64, copies of the baseline and prototype release binaries stripped with the same `strip -x` command measured 20,536,680 and 21,116,408 bytes respectively (+579,728 bytes, +2.82%). This measures the addon itself.

### Distance precision

The following two-vector cases use exact search and the same Float32 input for both index storage types. I8 quantization can change a tier at the boundary, consistent with the choice of storage in the existing `MlStore`. The shared thresholds remain unchanged.

| Input cosine distance | F32 distance / tier | I8 distance / tier |
| ---: | --- | --- |
| 0.0008 | 0.000800 / Close | 0.000774 / Close |
| 0.0010 | 0.001000 / Close | 0.001114 / Similar |
| 0.0012 | 0.001200 / Similar | 0.001114 / Similar |
| 0.0190 | 0.019000 / Similar | 0.018830 / Similar |
| 0.0200 | 0.020000 / Similar | 0.020320 / Related |
| 0.0210 | 0.021000 / Related | 0.020320 / Related |

## Performance

Single release-build runs on a MacBook Pro with Apple M1 Pro (10 cores, 32 GB RAM), macOS 27.3. These are synthetic measurements, including intentionally dense bursts of approximately 120 photos per cluster. They exclude actual model inference, IndexedDB reads, Electron IPC and user-interface rendering.

### Encrypted native scan

The new Rust example uses 512-dimensional vectors, the actual `0.04` grouping threshold and batches of 1,000. Ingestion excludes fixture generation. The graph phase calls `build_pending_graph` explicitly and includes graph persistence. Grouping includes the stored-neighbor search and the grouping pass. Peak RSS measures the process over the whole scan, including neighbor accumulation. Disk use is sampled after ingestion batches, graph construction and grouping.

| Photos | Storage | Open | Ingest | Graph | Search + group | Cleanup | Peak RSS | Sampled disk |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | I8 | 10 ms | 10 ms | 51 ms | 60 ms | 12 ms | 14 MiB | 0.67 MiB |
| 10,000 | I8 | 16 ms | 125 ms | 381 ms | 193 ms | 6 ms | 57 MiB | 6.70 MiB |
| 100,000 | I8 | 5 ms | 1.10 s | 4.05 s | 2.56 s | 13 ms | 459 MiB | 67.13 MiB |
| 1,000 | F32 | 6 ms | 13 ms | 89 ms | 110 ms | 5 ms | 20 MiB | 2.13 MiB |
| 10,000 | F32 | 5 ms | 152 ms | 947 ms | 278 ms | 6 ms | 74 MiB | 21.31 MiB |
| 100,000 | F32 | 5 ms | 1.60 s | 9.75 s | 3.18 s | 19 ms | 607 MiB | 213.23 MiB |

At 1,000 photos, exact I8 and F32 searches respectively took 61 ms and 108 ms with graph construction skipped. Exact and approximate runs had the same group and member counts (52 groups, 993 photos) for each storage type at this scale. The index memory estimate at 100k was 76.1 MiB for I8 and 225.8 MiB for F32 before grouping, compared with the higher whole-scan peak RSS above.

### Actual Node-to-N-API scan

The JS example generates separate synthetic clustered Float32 arrays, sends 1,000 embeddings per synchronous `add`, and calls the production `finish` binding. Ingestion includes JS-to-Rust conversion and native writes. Finish includes marshalling the candidate list, graph construction, grouping, returning the results and scratch cleanup. Peak RSS includes Node and the loaded addon. Disk sizes are sampled while finishing, so short-lived files may be missed.

| Photos | Ingest | Longest batch | Finish call before promise | Finish total | Peak RSS | Sampled disk | Scratch remaining |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1,000 | 9 ms | 9 ms | 0.8 ms | 99 ms | 68 MiB | 0.5 MiB | None |
| 10,000 | 111 ms | 22 ms | 3.4 ms | 572 ms | 124 MiB | 5.5 MiB | None |
| 100,000 | 1.04 s | 19 ms | 32.5 ms | 6.34 s | 588 MiB | 54.6 MiB | None |

A 10 ms JavaScript interval fired 581 times during the 100k async finish. Native graph construction and search leave the Node event loop responsive; the bounded ingestion calls and initial candidate marshalling still occupy the calling worker synchronously. In a separate forced-process-termination experiment, the killed process left `clip.vecdb` and `clip.vecdb.lock` in its scratch directory. The parent successfully removed its owned scratch root. The Desktop utility-process integration needs to own that root and remove abandoned directories on restart; the native prototype alone cannot clean up after a process kill.

### Existing vector benchmark

The upstream `vecdb_bench` ran at all three scales with both I8 and F32. Its distribution and adaptive stored-query distance caps (approximately 0.35–0.52) differ from the similarity feature. These results measure general nearest-neighbor recall and full stored-key search, not photo grouping accuracy at 0.04.

| Photos | I8 approximate vs exact recall@10 | I8 exact vs F32 truth recall@10 | I8 stored search | F32 approximate vs exact recall@10 | F32 stored search |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 100.0% | 99.6% | 61 ms | 100.0% | 105 ms |
| 10,000 | 99.8% | 99.4% | 621 ms | 99.8% | 2.07 s |
| 100,000 | 98.5% | 99.4% | 28.38 s | 98.3% | 65.35 s |

## Interpretation and remaining work

The temporary I8 index is suitable for continuing the prototype. It matches the existing search representation, and the 100k dense fixture completed in approximately 7.7 seconds of native phases (or 7.4 seconds of N-API open, ingest and finish), compared with approximately 14.6 seconds for the F32 native phases. The whole-process memory peak of roughly 0.6 GiB at 100k in Node warrants measurement on actual libraries, especially bursts and incomplete indexing. Measure end-to-end latency and memory through the Desktop utility process before deciding whether to retain an index across scans. A fresh index also avoids the invalidation and key-management work of a retained cache.

Stage 2 still needs bounded IndexedDB reads, compatible embedding and membership selection, the real Comlink transfer path, utility-process cancellation and abandoned-directory recovery. Confirm platform packaging in existing Linux and Windows CI jobs and run the Desktop flow with representative synced CLIP and person fixtures. The prototype exposes no UI or deletion operations.

## Reproduction

From a compatible Rust workspace, with the feature applied:

```sh
cargo test --locked -p ente-photos similar_images
cargo test --locked -p ente-cli --test cli similar::
cargo codegen napi
cargo build --locked -p ente-photos-napi --release
cargo build --locked -p ente-photos-napi --release --target x86_64-apple-darwin
cargo run --locked -p ente-vecdb --example vecdb_bench --release -- --scales 1000,10000,100000 --dims 512 --storage i8
cargo run --locked -p ente-vecdb --example vecdb_bench --release -- --scales 1000,10000,100000 --dims 512 --storage f32
cargo run --locked -p ente-photos --example similar_images_bench --release -- 100000 i8
cargo run --locked -p ente-photos --example similar_images_bench --release -- 100000 f32
```

The `similar_images_bench` example accepts a photo count, `i8` or `f32`, and an optional `exact` argument. To measure per-process peak RSS on macOS, build the example first and use `/usr/bin/time -l` on the executable. The N-API CLI can build a platform `.node` addon using `node desktop/scripts/napi.js build` with the desktop npm dependencies installed. From the repository root, point `ENTE_PHOTOS_NAPI` at the compiled `.node` file and run:

```sh
node --test rust/bindings/napi/photos/tests/similar-images.cjs
node rust/bindings/napi/photos/examples/similar-images.cjs 100000
```
