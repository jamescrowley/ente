# Similar images desktop prototype — review and removal

23 December 2026. Extends the [Stage 1 native prototype](similar-images-stage1.md) on the `desktop-similar-images` branch.

Updated 29 December 2026 for the review and removal changes through `555c391cfa`. The benchmark results below describe the original Stage 2 build.

## Review flow

Desktop now exposes **Free up space → Similar images** and the corresponding sidebar search shortcut. The review screen uses the existing Photos theme, thumbnail cards, full-size viewer and gallery cleanup navigation. It reports scan coverage and missing compatible CLIP indexes, offers a refresh and retry, and displays Close, Similar and Related groups. Users can sort groups by total size, newest timestamp or member count, compare previews and select individual files. Suggested selection retains the first image and additional favorites. The selection summary is scoped to the current tab and at least one member of every group is retained. Machine learning enablement uses the existing consent flow.

### Matching and review decisions

- The native scan assigns Close matches first (distance ≤ 0.001). The wider pass uses remaining files with matching people, up to 0.04. Similar ends at 0.02 and Related covers the rest. A file appears in only one group. A close pair can therefore exclude a third copy that would qualify for the wider pass.
- Same format only is the default. Format filters use original extensions and treat JPG and JPEG alike. Same filename rescans within repeated display names, including the extension and ignoring case. This lets two same-name copies match even when the unrestricted scan would put them in different groups. Changing either matching filter resets selections.
- Best copy defaults to favorites, then pixel count. At equal resolution, JPEGs at least 10% smaller than the largest JPEG fall behind it. Date evidence then favors explicit edits, saved photo dates and corroborated timestamped filenames. Earlier dates and larger sizes break ties. File size is a heuristic for quality.
- Review status filters the current tier by all groups, any warning, no warnings or a specific reason. A group can have several reasons. Counts on the tabs and filter refer to groups. The footer counts selected images and the groups containing them. Manual choices survive review-filter changes. Details stays open beside the preview or below it on narrow windows.
- Warnings suppress automatic selection for the whole group. The checks compare saved dates, captions, edits, time zones, camera details, named people and Live Photo motion against retained copies. Location coverage and coordinate differences are checked across the group. The confirmation reevaluates the actual manual choices.
- RAW files with the same filename prefix and extension, frame numbers one or two apart and different hashes trigger Possible bracket or burst when their stored creation times match. With matching camera make and model, the times can differ by up to one second. The middle frame may be outside the group. This catches intentional variants such as Sony white balance and DRO brackets without downloading originals. Confirming the camera mode requires MakerNotes.

### Removal and recovery

The [removal service](../../web/apps/photos/src/services/similar-image-removal.ts) freezes the checked images in the current view. At least one copy must remain in each group. The confirmation highlights shared albums, favorites and metadata risks. Trash affects the Ente account and every synced client, including when the local Desktop profile is a clone.

Following mobile's Similar images flow, each affected album that lacks a retained copy receives all retained copies from that group. Favorites and Uncategorized are excluded from automatic additions. A manually selected favorite can lose its favorite status. Desktop checks ownership and destination permissions, syncs and verifies the replacements before sending Trash requests through owned collection IDs. Missing permissions or unconfirmed replacements stop the move to Trash.

Album additions and Trash batches are separate operations. After an interruption, some additions or moves may have succeeded. Sync, check Trash and the affected albums, then refresh the review before retrying. The service does not transfer EXIF or other file metadata.

## Scan and lifecycle

The Photos service reads all saved collection memberships before building candidates. It excludes videos, foreign-owned images, trash and images present in any hidden collection. Each eligible file appears once. The snapshot records its album memberships, favorite status, file size and an owned trash source if established. If any membership is unknown or there is no owned source, its selection is disabled. Results use the existing edited creation timestamp and filename helpers.

The ML web worker reads compatible local CLIP indexes in batches of at most 1,000 file IDs, completes each IndexedDB transaction, and packs valid 512-dimensional vectors into one Float32Array per batch. Non-finite, malformed, zero-length and zero-norm embeddings are excluded from the checked count. The existing remote indexing/version checks govern saved CLIP indexes.

The actual Electron 42.11.18 utility-process test exposed a transport restriction. Passing an ArrayBuffer in the Comlink transfer list stalled at the first ingestion call and timed out. Sending a packed typed array using the existing structured-clone transport succeeded, so the implementation uses that path. Each page limits the copied Float32 payload to approximately 2 MiB. Embeddings stay in the ML worker and the native utility process.

Person assignments come from the synced cgroup snapshot, resolved using the shared Rust `people::face_people` function also called by the CLI. This includes rejected-face handling and the deterministic first-face/last-cluster conflict resolution in `person_links`. Ignored people remain part of face matching. Unassigned local clusters and manual file assignments are excluded. Desktop's clustering reconciliation updates synced cgroups when it modifies assigned clusters; the scan reads those saved assignments. Desktop's displayed people index can have different conflict resolution and include local clusters. A comparison against actual mobile accounts with conflicting assignments and incomplete face indexes remains useful before release.

The native utility process accepts only one active scan. Each scan gets a fresh encrypted index and ephemeral key. Cancel, navigation, logout and ML disable stop further batches and suppress late results. During native grouping, cancellation suppresses the result immediately, while the asynchronous native task finishes and deletes its scratch files. A new scan waits for the cancelled native task to release the index. The utility process also disposes of an unfinished scan when its message port closes. Abandoned scratch directories are purged at application startup, utility-process replacement and process exit. No embedding data or key is written to logs.

A CLIP revision tracks saved-index changes during paging, and cgroup timestamps detect changed person assignments. Changes to reviewable membership, file versions or favorites invalidate a review. An unchanged background pull preserves it. Index changes show an advisory while review remains available. Refresh reconstructs the scan and suggested selection. Groups and previews containing images now hidden, trashed, absent from the library or owned by another account are suppressed.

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

The updated branch passed 600 Photos tests, targeted lint and the Desktop renderer build. Removal tests use mocked album and Trash operations. A live end-to-end removal against Museum, including failure recovery and shared albums, and Linux/Windows package builds remain release verification work.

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
