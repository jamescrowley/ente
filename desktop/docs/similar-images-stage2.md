# Similar images desktop prototype — Stage 2

23 December 2026. Extends the [Stage 1 native prototype](similar-images-stage1.md) on the `desktop-similar-images` branch.

## Review flow

Desktop now exposes **Free up space → Similar images** and the corresponding sidebar search shortcut. The review screen uses the existing Photos theme, thumbnail cards, full-size viewer and gallery cleanup navigation. It reports scan coverage and missing compatible CLIP indexes, offers a refresh and retry, and displays Close, Similar and Related groups. Users can sort groups by total size, newest timestamp or member count, compare previews and select individual files. Suggested selection retains the first image and additional favorites. The selection summary is scoped to the current tab and at least one member of every group is retained. Machine learning enablement uses the existing consent flow.

The review view has temporary selections and exposes no mutation of photo or album records. Explicit-selection removal and its confirmation are Stage 3.

## Scan and lifecycle

The Photos service reads all saved collection memberships before building candidates. It excludes videos, foreign-owned images, trash and images present in any hidden collection. Each eligible file appears once. The snapshot records its album memberships, favorite status, file size and an owned trash source if established. If any membership is unknown or there is no owned source, its selection is disabled. Results use the existing edited creation timestamp and filename helpers.

The ML web worker reads compatible local CLIP indexes in batches of at most 1,000 file IDs, completes each IndexedDB transaction, and packs valid 512-dimensional vectors into one Float32Array per batch. Non-finite, malformed, zero-length and zero-norm embeddings are excluded from the checked count. The existing remote indexing/version checks govern saved CLIP indexes.

The actual Electron 42.11.18 utility-process test exposed a transport restriction. Passing an ArrayBuffer in the Comlink transfer list stalled at the first ingestion call and timed out. Sending a packed typed array using the existing structured-clone transport succeeded, so the implementation uses that path. Each page limits the copied Float32 payload to approximately 2 MiB. Embeddings stay in the ML worker and the native utility process.

Person assignments come from the synced cgroup snapshot, resolved using the shared Rust `people::face_people` function also called by the CLI. This includes rejected-face handling and the deterministic first-face/last-cluster conflict resolution in `person_links`. Ignored people remain part of face matching. Unassigned local clusters and manual file assignments are excluded. Desktop's clustering reconciliation updates synced cgroups when it modifies assigned clusters; the scan reads those saved assignments. Desktop's displayed people index can have different conflict resolution and include local clusters. A comparison against actual mobile accounts with conflicting assignments and incomplete face indexes remains useful before release.

The native utility process accepts only one active scan. Each scan gets a fresh encrypted index and ephemeral key. Cancel, navigation, logout and ML disable stop further batches and suppress late results. During native grouping, cancellation suppresses the result immediately, while the asynchronous native task finishes and deletes its scratch files. A new scan waits for the cancelled native task to release the index. The utility process also disposes of an unfinished scan when its message port closes. Abandoned scratch directories are purged at application startup, utility-process replacement and process exit. No embedding data or key is written to logs.

A CLIP revision tracks saved-index changes during paging, and cgroup timestamps detect changed person assignments. Gallery library, indexing and people-state updates mark completed reviews stale. Refresh reconstructs the scan and suggested selection. Groups and previews containing images now hidden, trashed, absent from the library or owned by another account are suppressed.

## Actual Electron measurements

Apple M1 Pro, 32 GB RAM, macOS 27.3, release native addon and Electron 42.11.18. The committed `desktop/scripts/test-similar-images.js` sends synthetic packed arrays from a real renderer web worker via Comlink and `MessagePortMain` to the same native scanner used by the ML utility process. The timings cover IPC and native ingestion, then candidate marshalling, graph construction, search, returning groups and native scratch cleanup. They exclude IndexedDB reading, real CLIP generation, actual thumbnails and rendering. The utility-process RSS includes the earlier small cancellation fixtures in the same process.

| Photos | IPC + ingestion | Finish | Utility peak RSS |
| ---: | ---: | ---: | ---: |
| 1,000 | 10 ms | 178 ms | 79 MiB |
| 10,000 | 131 ms | 620 ms | 116 MiB |
| 100,000 | 1.22 s | 7.15 s | 484 MiB |

A separate 100k run took 7.91 seconds for ingestion and finish combined. The results support keeping a fresh temporary I8 index in Stage 2. Measure actual end-to-end library performance before making a retained-index or cooperative native cancellation decision.

The real Electron integration fixture exercised all three distance tiers, abandoning an index before grouping, cancellation during asynchronous grouping, starting a new scan after cancellation, port-close disposal and cleanup of an abandoned directory. It verified that the scratch root was empty when done.

## Verification

- Photos web test suite — 580 tests passed across 70 files, including candidate/membership selection, paging, coverage, invalid vectors, stale results, cancellation, ingestion error cleanup, selection rules, and cleanup/sidebar navigation.
- Real N-API addon — four JavaScript tests passed, including the Stage 1 scan fixtures and person-link conflicts, rejection, ignored people and exclusion of manual tags.
- macOS arm64 and Intel release addon builds succeeded using the isolated Cargo compatibility adjustment described in Stage 1. The generated N-API declarations and Desktop TypeScript compile succeeded.
- The three existing Photos WASM packages and the Desktop Photos renderer production build succeeded. Web and Desktop TypeScript checks and targeted ESLint passed.
- A hidden Electron fixture rendered the actual review component against a synthetic library with mocked thumbnails, ML consent and preview. It verified the coverage message, default selection, active-tab selection isolation, retained-image guard, preview opening and closing, refresh, failure/retry, stale hidden-image suppression and enabling ML. The fixture uses no real account or deletion API.

The real account/Museum Desktop flow and Linux/Windows package builds remain release verification work. The UI follows the proposed review behavior for maintainer discussion; decisions about the removal confirmation, album preservation and favorites selected for trash belong to Stage 3.

## Reproduction

From `web/` with the existing Photos WASM packages generated:

```sh
npm run test --workspace photos
```

The Desktop renderer is built from `web/apps/photos/` with `_ENTE_IS_DESKTOP=1` and `next build --webpack`. From `desktop/`, generate N-API declarations and compile the main process using the repository's `npm run codegen:napi` and `npx tsc`. Point `ENTE_PHOTOS_NAPI` to the built `.node` addon and run the synthetic utility-process integration test:

```sh
ENTE_PHOTOS_NAPI=/absolute/path/to/addon.node SIMILAR_IMAGES_BENCH_COUNT=100000 npm exec -- electron scripts/test-similar-images.js
```

Set the benchmark count to 1,000 or 10,000 for smaller runs. The Electron test uses a disposable profile and synthetic vectors and cleans its scratch indexes. No model downloads are required.
