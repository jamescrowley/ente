# Proposed Similar images cleanup for Ente Desktop

Status — proposal for maintainer discussion, 23 December 2026.

Based on locally fetched `upstream/main` (`f0d92f3ad8`, 22 December 2026). The proposed desktop feature can be implemented against upstream independently of the two similar-photo removal and metadata-matching commits on `similar-extend-cli`.

## Implementation handoff

The agreed initial direction is the smallest native-only prototype using a temporary encrypted, file-backed `VecDb` directly from the existing Desktop N-API worker. Add the narrow shared `groups_in_index` adapter in `ente-photos` and reuse the grouping algorithm. Prefer the existing stored-search visitor to reduce memory overhead. Use `MlStore` as a correctness reference. The prototype should establish whether a per-scan index is adequate before considering a persistent cache, an in-memory index API or a broader ML storage migration.

As of 23 December 2026, this document is the only new desktop-feature artifact. There is no implementation, saved source patch, generated binding or new test. The 37-added/9-removed-line draft was evaluated in memory against upstream and parsed by Rustfmt. Its proposed API and the small refactoring are described below. No benchmark has been run for the proposed desktop integration.

The checkout at handoff is `similar-extend-cli` at `5cd69d9ef6751051c27911aa94a2d36ed01f2275`. Locally fetched upstream is `f0d92f3ad843e3155c25217ea1ccd218681ce459`. The root `AGENTS.md` and `rust/apps/cli/proposed-similar-photo-deduplication.md` are already staged from separate work. This plan is untracked at `desktop/docs/proposed-similar-images.md`. Recheck these details before making changes. Use an isolated branch or worktree based on upstream for desktop work and keep the existing CLI changes and staging intact.

The next action is to establish a working Rust baseline on upstream. Cargo 1.97.1 fails at manifest parsing on both the current checkout and an isolated archive of the exact upstream commit. The error is `default-features = false cannot override workspace's default-features` while inheriting `ente-core` in `rust/crates/auth/Cargo.toml`. A prior compatibility workaround was tested on a disposable CLI checkout only. Its changes were not applied to this repository, and it has not been verified against the current upstream dependency graph. Keep any build compatibility fix separate from the desktop feature and start by checking the CI toolchain and existing workspace conventions.

Once the baseline builds, carry out Stage 1 with synthetic fixtures and the existing vector benchmark. The later UI and removal stages are defined below for context. Discuss the UX with maintainers before implementing the frontend, under the repository's contribution guidelines.

## Goal

Add **Similar images** to Desktop's **Free up space** section, using the same visual similarity algorithm as the mobile Photos app and CLI. Users should be able to find close copies and similar shots, compare them, select individual photos to remove, and reclaim storage while preserving the retained photos' album memberships.

The initial release targets the Electron desktop app and an account's existing cloud photo library. It uses the ML data already available to Desktop, including compatible indexes synced from mobile.

## Existing implementation

| Capability | Existing path |
| --- | --- |
| Exact duplicate detection and removal | [Desktop/web dedup service](../../web/apps/photos/src/services/dedup.ts), [Photos WASM binding](../../rust/bindings/wasm/lib/src/photos.rs), [Rust deduplication](../../rust/crates/photos/src/dedup.rs) |
| Large file detection | [Desktop/web large files service](../../web/apps/photos/src/services/large-files.ts) |
| Desktop ML inference | [Photos N-API binding](../../rust/bindings/napi/photos/src/lib.rs), [Electron ML utility process](../src/main/services/ml-worker.ts) |
| Desktop stored CLIP data and clusters | [IndexedDB ML storage](../../web/packages/new/photos/services/ml/db.ts), [CLIP service](../../web/packages/new/photos/services/ml/clip.ts), [ML worker](../../web/packages/new/photos/services/ml/worker.ts) |
| Shared visual grouping | [Rust similar_images module](../../rust/crates/photos/src/similar_images.rs), [MlStore](../../rust/crates/photos/src/ml_store/mod.rs), [vector database](../../rust/crates/vecdb/src/store.rs) |
| Mobile similar images | [Flutter binding](../../rust/bindings/frb/photos/src/api/ml_db_api.rs), [service](../../mobile/apps/photos/lib/services/machine_learning/similar_images_service.dart), [screen](../../mobile/apps/photos/lib/ui/tools/similar_images_page.dart) |
| CLI similar images | [Existing CLI list command](../../rust/apps/cli/src/photos/similar.rs) |

Desktop already creates compatible 512-dimensional CLIP embeddings through its Rust addon. Its indexing worker can also reuse compatible face and CLIP data received from the server without rerunning inference. The local embeddings and face clusters live in IndexedDB. Semantic text search currently computes cosine similarity in TypeScript over the saved embeddings.

The shared `similar_images` module is native-only and currently accepts `MlStore`, which manages a SQLite database and native vector indexes. It sorts eligible photos by creation time, searches for up to 100 nearest neighbours per reference photo, and groups close images first. Subsequent groups require matching sets of clustered people. Desktop has the data required by that algorithm but needs an adapter for its storage and worker architecture.

## User experience

The proposed navigation is Sidebar → Free up space → Similar images. Follow the existing Desktop cleanup screen conventions and the mobile feature's terminology.

- Show the entry on Desktop. If machine learning is disabled, show an explanation and a link or action to enable it using the existing ML preference. Respect the current account setting.
- Report the number of eligible photos checked and the number awaiting or missing ML indexes. Allow reviewing available results during incomplete indexing, clearly indicating coverage. Distinguish an empty complete search from unavailable or incomplete indexing.
- Provide a loading state with scan progress, an error/retry state, and grouped thumbnail results. Support refresh after additional files are indexed.
- Use the existing mobile distance categories and default search threshold.

  | Tab | Group's furthest distance from its reference image |
  | --- | --- |
  | Close | ≤ 0.001 |
  | Similar | > 0.001 and ≤ 0.02 |
  | Related | > 0.02 through the selected threshold |

  Default to 0.04, with Close selected initially. Matching uses the same seed-based grouping and distance rules as mobile. Members of a group can have different pairwise distances.

- Allow sorting groups by total size, newest date and number of images. Use favorite status, file size, displayed filename and file ID as a deterministic member ordering, consistent with the existing mobile and CLI preferences. Display actual individual file sizes, since visual matches can have different sizes.
- Follow mobile's initial selection of all but the first file and additional favorites in a group. Support changing the selection per file and previewing images at full size. Show the selected count and estimated reclaimable bytes for the active tab, with an explicit confirmation before trashing. Changing tabs should never silently delete files in another tab.
- For this cleanup workflow, require at least one retained image per selected group. Explicitly selecting a favorite for removal should require confirmation. Users can delete an entire set through the existing gallery deletion flow. These are proposed desktop interaction choices for maintainer review.

Start with the mobile default threshold and approximate search. The adjustable threshold (mobile permits 0.01–0.15) and exact search option can follow once scan performance is measured. The native API can accept both from the outset.

## Recommended architecture

Keep IndexedDB as Desktop's authoritative local ML store and add a derived native search index for a scan. No new ML model or server endpoint is required.

### First prototype — direct temporary VecDb

Use `VecDb` directly through its existing encrypted, file-backed API. `MlStore::bulk_search_stored` already delegates to `VecDb::bulk_search_stored`, and the shared grouping algorithm operates on the returned neighbours. A direct entry point requires only a small refactor of `similar_images.rs`.

| Consideration | Direct `VecDb` | Temporary `MlStore` |
| --- | --- | --- |
| Grouping integration | Shared candidate ordering, neighbour conversion and grouping with a new entry point | Existing `groups` entry point |
| Embedding storage | Derived vector index only | SQLite rows and derived vector index |
| Input representation | Existing Float32 buffers | `ClipEmbedding` uses Float64 values, converted to Float32 for the index |
| Scratch data encryption | Existing `VecDb::open_encrypted` | Encrypted vector index plus a SQLCipher setup callback for encrypted SQLite, as in the [CLI ML cache](../../rust/apps/cli/src/photos/ml.rs) |
| Storage API | Existing file-backed vector index | Existing `MlStore` |

Desktop already has its authoritative embeddings in IndexedDB. Direct access avoids an additional SQLite store and the associated SQLCipher build integration while retaining the same Rust search and grouping behavior. `ente-photos` itself still depends on SQLite in native builds, so verify the actual N-API dependency graph and packaged addon size.

Implement the first prototype with synthetic embeddings and the following existing operations.

1. Open a temporary CLIP index using `VecDb::open_encrypted` and `Key::generate`, with the default I8 storage.
2. Insert the compatible Float32 embeddings using `VecDb::bulk_add`, keyed by the file ID.
3. Call the new shared `groups_in_index` entry point with the candidates and person memberships.
4. Return group file IDs, distances and tiers through the existing N-API worker pattern. Delete the index using `VecDb::delete` and remove the scratch directory, including any sidecar files.
5. Compare results against `MlStore` on the same fixtures and measure construction, search and data transfer costs.

The source-only refactoring drafted against `upstream/main` was 37 added and 9 removed lines in `similar_images.rs`, excluding binding code and tests. Rustfmt parsed the draft. It has not been applied or compiled. The existing `MlStore` tests provide a reference implementation for the parity checks.

The direct prototype uses the existing file-backed vector database API throughout. A memory-only API or a persistent desktop vector cache is a separate design decision that depends on measured need. The desktop worker, UI and removal flow can stay the same if the derived index lifecycle changes.

```mermaid
flowchart TD
    UI[Similar images cleanup view] --> S[Photos cleanup service]
    S --> W[Existing ML web worker]
    W --> IDB[(IndexedDB embeddings and clusters)]
    W -->|Typed arrays and file metadata| E[Electron ML utility process]
    E --> N[Photos N-API addon]
    N --> V[Temporary encrypted VecDb]
    N --> R[Shared Rust similar_images grouping]
    R --> V
    R -->|File IDs, distances, tiers| UI
    UI -->|Confirmed selection| WASM[Existing authenticated Photos WASM session]
    WASM --> P[Shared Rust removal planner and executor]
    P --> A[Museum album-add and trash APIs]
```

### 1. Shared Rust similarity API

Refactor [`similar_images.rs`](../../rust/crates/photos/src/similar_images.rs) so its full-search grouping logic can also operate on a supplied `VecDb`. Keep the existing mobile and CLI entry points and their search scopes, full and incremental behavior, and defaults. Preserve the 100-neighbour limit, candidate ordering, distance conversion, two-pass grouping and person matching. Use `ente-photos` for product behavior and keep bindings limited to translating data and errors, as required by [Rust's repository guidelines](../../rust/AGENTS.md).

A possible public API is shown below for review. The existing `Candidate`, `People` and `Group` types already fit this purpose.

```rust
pub fn groups_in_index(
    index: &VecDb,
    candidates: &[Candidate],
    people: &People,
    max_distance: f64,
    exact: bool,
) -> Result<Vec<Group>>;
```

Share candidate ordering and neighbour result conversion with `groups` and `library_groups`. Extract the existing creation-time ordering and deduplication into a `Photos::from_candidates` helper and extract the existing neighbour key conversion into a private helper. The draft uses `VecDb::bulk_search_stored` followed by the existing private `group` function. Prefer the equivalent `VecDb::for_each_stored_search` visitor in the prototype to convert each match list to numeric file IDs as it arrives. This avoids holding all string-based neighbour keys in memory before conversion, following the precedent in [the shared face graph](../../rust/crates/photos/src/ml_store/face_graph.rs). Keep the existing `MlStore` search path, including its index fill and release behavior. `VecDb` already skips keys that are absent from the index and preserves stored-search input order, so Desktop's candidate-restricted index suffices. Mobile can search a wider stored index and filter its matches, so identical results across clients should be evaluated using the same candidate population, person assignments and exact search mode.

Use the existing [`VecDb`](../../rust/crates/vecdb/src/store.rs) APIs for adding vectors and `bulk_search_stored`. The existing `MlStore` uses the default `I8` index storage for CLIP, so use the same setting to start with and test distances near the Close threshold. Approximate graph search may vary with index construction order. Validate representative fixtures in exact mode before assessing approximate search recall.

The index and grouping entry points remain native. Add the necessary existing crate dependencies to `ente-photos-napi` (`ente-photos`, `ente-vecdb` and `ente-core` for key generation). When adding `ente-photos`, review the transitive native dependencies such as SQLite and confirm the existing desktop targets still build. The vector adapter needs no SQLite database or SQLCipher feature. A larger native ML storage migration would require a separate proposal.

### 2. Desktop ML adapter

Add a targeted scan method to the existing [ML worker](../../web/packages/new/photos/services/ml/worker.ts) and public ML service in [index.ts](../../web/packages/new/photos/services/ml/index.ts). Extend [ElectronMLWorker](../../web/packages/base/types/ipc.ts) and the [utility process](../src/main/services/ml-worker.ts) to expose it through the existing Comlink connection. Add the thin N-API adaptation in [napi/photos](../../rust/bindings/napi/photos/src/lib.rs).

Construct a candidate snapshot from all saved collection memberships before considering embeddings.

- Accept each active, current-user-owned image or live photo once by file ID. Exclude videos, trash, other people's photos, and any file appearing in a hidden collection even if it also appears in a normal collection. Use the existing hidden-collection logic and [`fileCreationTime`](../../web/packages/media/file-metadata.ts), which returns creation time in microseconds and respects edited time, matching the CLI's `created_at_micros` interpretation.
- Keep album memberships and a representative `EnteFile` for rendering. Resolve a writable, owned collection for trashing. A file whose memberships cannot be established should be ineligible for removal until refreshed.
- Read saved compatible CLIP indexes from IndexedDB and supply one valid, finite 512-dimensional embedding per candidate. Missing and invalid embeddings are excluded and counted. Existing index compatibility checks continue to govern synced data.
- Build the `People` map from person-linked face assignments. Investigate reusing [`ente_photos::people::face_people`](../../rust/crates/photos/src/people.rs), as the [CLI does](../../rust/apps/cli/src/photos/people.rs), with Desktop's synced cgroup records. Mobile's [`clustered_people` query](../../rust/crates/photos/src/ml_db/queries/persons.rs) joins person-linked clusters to faces. Desktop's [`reconstructPeopleState`](../../web/packages/new/photos/services/ml/people.ts) also includes local unassigned clusters and manually assigned file IDs, which have different semantics. Validate cgroup conflict resolution, rejected faces and freshly reconciled local assignments before choosing the mapping. Exclude unassigned clusters and manual file assignments unless comparison with the existing clients justifies different behavior.

Avoid loading all decrypted vectors into the renderer for large libraries. At 100,000 images the raw Float32 embedding payload alone is about 195 MiB. A recent upstream change (`8922eadb5e`) addressed out-of-memory crashes from materializing all face embeddings with IndexedDB `getAll`. Follow its bounded-read precedent in the [ML database](../../web/packages/new/photos/services/ml/db.ts). Read the IDB indexes in bounded pages, close each transaction before the IPC call, and send packed `Float32Array` buffers with file IDs by transferable IPC. Keep scan metadata bounded by library size and preserve deterministic input ordering.

Use an asynchronous scan-local native handle or equivalent worker-owned session to accept batches, build the graph, run grouping and return file IDs, distances and tiers. The native API owns comparison rules and computes groups. Validate buffer sizes and file IDs at the boundary. Reuse N-API async task patterns so native work runs off the utility process JS event loop. The renderer retains the result metadata and maps IDs to its existing thumbnail/preview components.

`VecDb` currently expects a file path. Let Desktop supply a per-scan scratch directory and use the existing encrypted vector-index constructor with a freshly generated in-memory key. Release the handle and remove all associated index files on success, error or cancellation. Purge stale scan directories after a crash on the next startup. The source of truth remains IndexedDB, and logout/ML disable ends outstanding work and disposes scan data. Avoid persisting embeddings or keys in logs. Reuse existing worker disposal on logout and process loss, and discard late results on navigation or account changes. Allow only one scan at a time. Cancellation should stop subsequent batches and suppress results immediately. Confirm whether the native grouping call needs cooperative cancellation for long-running searches.

For the first version, build a fresh derived index per scan and hold results only for the current review session. Capture the eligible file IDs and face assignments at the start. Because indexing can continue during paged reads, report coverage from the embeddings actually inserted, and mark results stale when the saved library or ML data changes during a scan. The performance prototype should determine whether to retain the encrypted derived index between scans before the feature ships. Any retained index must track additions, deletions, reindexing, account identity and ML version.

### 3. Integrate with Desktop's cleanup views

Add `SimilarImagesView.tsx` alongside [DuplicatesView](../../web/apps/photos/src/components/gallery/sections/cleanup/DuplicatesView.tsx) and [LargeFilesView](../../web/apps/photos/src/components/gallery/sections/cleanup/LargeFilesView.tsx), backed by a new `web/apps/photos/src/services/similar-images.ts` service. Reuse tiles, previews, virtualized lists, selection controls, dialogs, error indicators and the existing `onRemoteFilesPull` callback where their behavior fits. Use the desktop layout and per-file selections suitable for images with differing sizes.

Extend the existing navigation contract for a `similar-images` cleanup overlay.

- [FreeUpSpace](../../web/apps/photos/src/components/sidebar/FreeUpSpace.tsx), [Sidebar](../../web/apps/photos/src/components/sidebar/Sidebar.tsx) and [PhotosNavigationShell](../../web/apps/photos/src/components/gallery/navigation/PhotosNavigationShell.tsx) for entry and route wiring.
- [Navigation state](../../web/apps/photos/src/components/gallery/navigation/navigation-state.ts), [navigation context](../../web/apps/photos/src/components/gallery/navigation/PhotosNavigationContext.tsx), [section registry](../../web/apps/photos/src/components/gallery/sections/registry.tsx) and [gallery operations](../../web/apps/photos/src/components/gallery/hooks/use-gallery-operations.ts) for overlay lifecycle, back navigation and suppression of underlying gallery actions.
- [Sidebar search registry](../../web/apps/photos/src/services/search/sidebar-search-registry.ts) and [search types](../../web/packages/new/photos/services/search/types.ts) for the desktop-only settings shortcut.

Use normal translation keys and the existing device/ML availability pattern. Refresh or discard results when the candidate snapshot becomes stale. Keep selection by file ID, deduplicate it and require new confirmation when a refresh changes the proposed removal.

## Album-preserving removal

Exact-duplicate cleanup already runs via WASM using the authenticated Photos session maintained by [authenticated-session.ts](../../web/apps/photos/src/services/authenticated-session.ts). Its executor in [`dedup/removal.rs`](../../rust/crates/photos/src/dedup/removal.rs) performs album additions before trashing, validating that required file and collection keys are present. Reuse the executor for explicitly selected similar-photo groups.

Add a portable shared Rust planner in the `dedup` domain with group members, per-file album memberships, and explicit retained/removed selections as inputs. It returns the existing `RemovalPlan` containing `additions` and `trash_ids`. This can compile to WASM without the native-only similarity search module. A similar-photo group can contain several retained images or several distinct file sizes, and the existing exact-duplicate planner chooses its own retained file, so the new planner needs explicit selections.

For every album that would lose its last member of a selected group, add the retained group's images before trashing the selected ones, following mobile's existing symlink behavior. Include albums outside the displayed group or current gallery view. If an album already contains a retained member of that group, no addition is necessary. Deduplicate additions and validate all group membership IDs, selections and non-empty retained sets. Reuse the executor for encryption, batching, progress and error propagation.

Add a WASM binding alongside `photosExecuteDuplicateRemoval` and a typed wrapper in [web/packages/wasm/photos/index.ts](../../web/packages/wasm/photos/index.ts) that accepts explicit groups, calls the shared planner and executes the resulting plan using the existing session. Keep the exact-duplicate command's existing API and selection rules. User confirmation occurs before executing the plan. Where a preview is needed, expose the planner's result through the same shared logic.

Before removal, use the queued `onRemoteFilesPull` flow to refresh collections, files and trash. Re-read all accessible account memberships, ownership, hidden status, favorites and permissions. Use [`canAddFilesToCollection`](../../web/packages/new/photos/services/collection.ts) to check every required destination (owner, admin or collaborator). Abort the operation if any required album cannot be preserved or the user needs to reconsider changed selection data. Require a valid source collection for each trash item and verify all target file IDs still belong to the account. Presentation and collection-key retrieval stay in the Photos client.

The existing executor is sequential across additions and trash batches, so a failed addition prevents subsequent trashing. A later network or trash failure can leave some additions or trash batches completed. Refresh after errors as well as success, show the actual updated results, and recompute any retry from refreshed memberships and the remaining files. Do not silently retry a previously approved removal plan against stale data. Acquire the normal gallery-operation blocking state during removal to avoid conflicting local mutations. Remote changes from another client remain possible between the refresh and the API calls under the current server contract.

The upstream CLI currently exposes listing only. The `similar-extend-cli` branch's `similar_images::plan_removal` implements automatic selection and album preservation in the native module. The portable planner proposed here is a natural common destination for that behavior once the CLI change is accepted, with the CLI's automatic selection expressed as an input to the same planner. Both desktop listing and removal can be implemented directly on upstream.

## Implementation sequence

### Before coding

Use a clean checkout based on up-to-date upstream for the desktop implementation, avoiding the separate CLI feature branch. Verify the unmodified Rust workspace builds and the existing similarity tests pass. An isolated copy of `f0d92f3ad8` still failed `cargo metadata --no-deps --format-version 1 --locked --offline` with the same Cargo 1.97.1 default-feature inheritance error as the local branch. This confirms a baseline issue independent of the proposed desktop feature. Establish a working toolchain or isolated compatibility fix before interpreting prototype compilation or performance results.

Check with maintainers whether a Desktop ML-store migration or similar-image UI is already planned, and discuss the proposed interaction before frontend implementation. The public [storage optimization documentation](https://ente.photos/help/photos/features/albums-and-organization/storage-optimization) describes Similar images as a mobile feature, while the [Rust CLI announcement](https://ente.photos/blog/new-ente-cli/) describes the shared Rust direction. The local upstream history and public searches did not identify a competing desktop similarity implementation. This does not establish maintainers' future plans. The native prototype can proceed independently of UI design review once its baseline build is working.

| Stage | Scope | Reviewable result |
| --- | --- | --- |
| 1 | Direct encrypted `VecDb` prototype, small shared Rust grouping adapter and N-API access | Parity against `MlStore`, measured performance, existing desktop targets build, no new UI |
| 2 | Desktop scan service and cleanup screen | A working desktop-only Similar images review flow with the existing mobile categories, coverage, previews and file selection |
| 3 | Shared explicit-selection removal planner, WASM binding and desktop confirmation | Album-preserving removal from the review flow, including favorites, sharing permissions and failure recovery |
| 4 | Release verification | End-to-end tests, desktop builds, screenshots and a desktop change entry |

Discuss the proposed interaction with maintainers before UI work, as required by the repository's contribution guidelines. Stages 1–3 can be small ordered PRs. Stage 2 can ship as a review-only feature or remain behind an existing development gate until Stage 3 is ready, depending on maintainer preference.

## Remaining investigation

The direct `VecDb` integration is the proposed starting point. The questions below identify the evidence needed to validate its use in the shipped feature. They are ordered by the implementation stage they affect.

| Question | Investigation and decision | Stage |
| --- | --- | --- |
| Can the N-API addon build with the shared Photos crate? | Check the dependency feature graph, generated TypeScript declarations and addon size. Compile the addon on macOS, Windows and Linux using existing packaging jobs. Resolve the current Cargo manifest compatibility issue independently of the feature. | 1 |
| Does a fresh temporary index provide acceptable scan times? | Measure opening, paged ingestion, graph construction, grouping and cleanup separately at 1k, 10k and 100k photos. Collect peak memory and disk use, including the neighbour results before grouping, and test large bursts with many qualifying neighbours. Compare against `MlStore` as the reference where useful. Select a retained encrypted index only if repeated construction is too expensive. | 1 |
| Are the distance results compatible with mobile and CLI? | Compare exact-mode groups using identical embeddings, ordered candidates and person memberships. Test Float32 versus I8 storage and representative pairs near 0.001 and 0.02. Mobile's [account ML database](../../mobile/apps/photos/lib/db/ml/db.dart) stores I8 vectors whereas Desktop's saved embeddings are floating-point. Measure approximate-search recall separately from quantization error and the effect of construction order and candidate scope. Keep upstream thresholds unless the evidence justifies a shared change. | 1 |
| Can Desktop transfer the data efficiently and cancel a scan? | Prototype bounded IndexedDB reads with transferable typed arrays through the actual Comlink and N-API path. Measure peak memory at each stage and how long native work occupies its worker. Check responsiveness, worker termination, and whether cooperative cancellation during graph construction/search is needed. | 1–2 |
| Can temporary native data be reliably cleaned up? | Validate the existing encrypted index round-trip, disposal of the native handle and all scratch files on success and failure, and crash recovery. Confirm how native tasks behave when navigating away, disabling ML or logging out. If a persistent index is justified later, determine its account key, invalidation and migration strategy separately. | 1–2 |
| How closely can Desktop reproduce the person-matching rules? | Compare `face_people` from synced cgroups with actual mobile person-linked face assignments and Desktop's reconciled clusters. Test rejected faces, overlapping assignments, ignored people, unassigned local clusters and manual tags. Determine whether syncing and using cgroups is sufficient or current local assignment state must also be incorporated. | 2 |
| How should scans behave as indexing and library sync continue? | Check the existing file and ML change signals for tracking stale results and coverage during paged reads, including embedding changes, restored and trashed files, new uploads, and person reassignment. Establish whether a scan snapshot is sufficient and how results are invalidated so refresh and retry remain understandable. | 2 |
| Does the proposed review interaction match maintainers' expectations? | Discuss tab-scoped selection, default preselection, retention of favorites and at least one image per group, threshold controls and handling of incomplete indexing. Decide these user-facing details before exposing removal. | 2–3 |
| Can all relevant album memberships be safely preserved? | Verify the available account membership data, an owned trash source collection, owner/admin/collaborator permissions, missing keys, read-only albums and changes during a review. Exercise additions-before-trash and partial-failure recovery against Museum. Agree on the shared explicit-selection planner contract and how it can later be reused by CLI removal. | 3 |

### Performance investigation using the existing benchmark

Upstream changes provide useful reference measurements. [#15173](https://github.com/ente/ente/pull/15173) reported approximately 5.5 seconds per similar search for 20k vectors before graph persistence and 1.7 seconds after it in a release build. [#14467](https://github.com/ente/ente/pull/14467) measured graph construction separately on a Pixel 8, including multi-second construction at 20k and 50k vectors, with deferred graph building improving write times. [#15392](https://github.com/ente/ente/pull/15392) reported peak heap of 35 MiB compared with 232 MiB for the face graph on 100k synthetic vectors and width 30 when using the stored-search visitor rather than collecting all string matches initially. These published measurements are specific to their respective implementations and fixtures. They support starting with a temporary index, measuring repeated construction, and converting neighbours via the existing visitor. None measures the proposed Desktop integration end to end.

[`vecdb_bench.rs`](../../rust/crates/vecdb/examples/vecdb_bench.rs) already exercises bulk ingestion, storage size, approximate and exact query performance, recall, and stored-key searches for every indexed vector with a 100-neighbour limit. Run it with CLIP dimensions in release mode as a baseline, from `rust/`.

```sh
cargo run -p ente-vecdb --example vecdb_bench --release -- \
    --scales 1000,10000,100000 --dims 512 --storage i8
```

Repeat with `--storage f32` for comparison. Its synthetic distribution and distance threshold are general benchmark inputs, so supplement it with the actual similar-images thresholds, clustered photo fixtures and the encrypted scratch path. Compare the complete scan, including IndexedDB reads and native transfer, before deciding whether to introduce an index retained across scans.

The grouping pass requires neighbours from the whole eligible library before it produces disjoint groups. Ingesting vectors in batches is safe if every batch populates the same index before searching. If queries are later split into chunks for progress or cancellation, `restrict_to_input=true` would constrain each query to its own chunk and miss cross-chunk matches. On a scan index containing only eligible candidates, search each chunk against the whole index with `restrict_to_input=false`, then group the combined ordered matches. Verify equivalence with the single bulk search before adopting chunked queries. This avoids changing the grouping rules to support cancellation.

### Other index options

Use the prototype measurements to decide whether a different index lifecycle is justified.

| Option | When to consider it |
| --- | --- |
| Fresh temporary `VecDb` | Initial approach. Reuses the existing encrypted file-backed index and needs the small shared grouping adapter. |
| Temporary `MlStore` | Reference for correctness and comparative performance. Introduces an additional SQLite database if used for Desktop. |
| Retained encrypted `VecDb` | If building a new index on every scan is too slow. Reuse between scans requires deterministic invalidation and account-bound key management. |
| In-memory vector API | If filesystem persistence or snapshot overhead is a measured bottleneck. The existing vector arena and graph live in memory internally, but an in-memory public API would be a broader `ente-vecdb` change for separate review. |

Desktop's existing single-query semantic search is a poor fit for all-library image similarity on large collections due to the cost of repeated pairwise vector comparisons. A browser-compatible grouping/search implementation or a migration of the authoritative ML store can be considered as independent future work.

## Verification and performance

- **Rust grouping:** run the existing mobile/CLI grouping tests and compare the new vector-index entry point against `MlStore` on identical embeddings and candidate/person maps. Cover exact and approximate search, cutoff boundaries, reference ordering, missing embeddings, repeated IDs, different people, hidden candidates and large clusters. Keep existing incremental mobile tests passing.
- **Rust removal:** cover arbitrary retained and removed IDs, several retained members, multiple album memberships, favorites chosen by the caller, repeated or contradictory IDs, and failed album addition preventing trash. Test partial trash failure and safe replanning. Use the shared executor's existing integration tests as a starting point.
- **Bindings:** test actual N-API calls with known embeddings and returned tiers. Test the real WASM removal call using the style in [bindings.test.ts](../../web/packages/wasm/tests/bindings.test.ts). Measure the generated Photos WASM and N-API addon sizes before and after. Review native feature unification and platform packaging.
- **Photos service/UI:** follow [dedup.test.ts](../../web/apps/photos/tests/dedup.test.ts), [large-files.test.ts](../../web/apps/photos/tests/large-files.test.ts) and [gallery-sections.test.tsx](../../web/apps/photos/tests/gallery-sections.test.tsx). Exercise ML disabled and incomplete, empty/failed scans, refresh, active-tab selection, favorites, permission changes, missing membership data, preview, navigation and logout. Ensure duplicate and large-file flows still work.
- **End to end:** extend the [Desktop Playwright harness](../../web/e2e/run-desktop.ts) and [Desktop fixture](../../web/e2e/fixtures/desktop.ts) backed by Museum. Use deterministic test photo/ML fixtures with distinct hashes and similar embeddings, multiple albums, and a favorite. Launch Desktop, find both Close and Similar results, review selections, confirm removal, and verify the retained IDs and album relationships through a fresh server-backed pull. Include failure and retry coverage. Where native model downloads are impractical, pre-seed compatible encrypted remote ML fixtures so the actual sync, native grouping and removal paths still execute.
- **Benchmark:** run the existing vector benchmark and the representative desktop scan tests described above. Define acceptable latency with maintainers based on the measurements before choosing a caching strategy. No performance measurements have been made for this proposal.

Current verification status — the direct entry point has been sketched and formatted only. Attempting the existing `groups_the_candidates_in_the_clip_index` test on the local checkout failed at Cargo manifest parsing before compilation (`default-features = false` cannot override workspace's `default-features`, Cargo 1.97.1). Resolve this independently of the feature or validate in an isolated checkout with a compatible toolchain or manifest fix. No new Rust API, bindings or UI have been implemented or tested in the repository.

Planned validation commands from the component directories, subject to the repository's build prerequisites.

```sh
# rust/
cargo fmt --check
cargo test -p ente-photos similar_images
cargo test -p ente-photos dedup
cargo test -p ente-cli
cargo codegen napi

# web/
npm run build:photos-wasm
npm run test --workspace ente-wasm-tests
npm run test --workspace photos
npm run lint
npm run test:e2e:desktop

# desktop/
npm run lint
npm run build:quick
```

Verify production builds across supported desktop targets in CI. Add a user-facing desktop change entry and screenshots showing the new navigation, grouped results and removal confirmation. Record actual test and benchmark results in the PR.

## Possible follow-ups

- Adjustable threshold, exact-search toggle and incremental grouping cache, using the mobile precedent.
- Metadata matching and additional automated cleanup options if the CLI's matching/removal changes become part of upstream.
- A broader migration of Desktop ML storage and clustering into shared Rust, if maintainers want to pursue that direction.
- Browser Photos support once the native search/storage dependency can be addressed with an appropriate WASM design and artifact-size assessment.

The initial desktop feature needs the shared grouping adapter, native scan, grouped review UI and explicit-selection removal. It can be delivered with existing models, local ML storage, server APIs and existing authentication.
