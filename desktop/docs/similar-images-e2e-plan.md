# Desktop Similar images end-to-end test plan

29 December 2026. Planned coverage for the [review and removal flow](similar-images-stage2.md) on `desktop-similar-images`. The existing Photos tests mock album and Trash operations. This plan exercises the real Desktop UI, native grouping, authenticated requests and Museum persistence. No removal scenarios have run end to end yet.

## Isolation and prerequisites

Run in a separate disposable checkout of the feature revision with its own build outputs. The Desktop runner rebuilds the native addon, main process and Photos renderer for its temporary backend. Sharing those outputs with an everyday build could leave that build pointing at a defunct test endpoint.

Use the repository's [Desktop runner](../../web/e2e/run-desktop.ts) through the npm script. It starts a temporary Museum, PostgreSQL and object storage via [with-museum](../../rust/crates/test-support/src/bin/with-museum.rs). Use the Node, Rust, Go, web and Desktop dependencies required by the existing runner. Start with port 3008 free. The [Desktop configuration](../../web/e2e/desktop.config.ts) uses one worker, no retries and a ten-minute test timeout.

- Use the [Electron fixture](../../web/e2e/fixtures/desktop.ts) with a fresh temporary profile. It verifies the actual user-data path and shares only a test model asset cache across runs. Never copy an existing profile, session, key, export destination or watched folder into the test.
- Use [test account creation](../../web/e2e/fixtures/account.ts) and the runner's verification code. Before uploading or mutating, check that the renderer's API origin matches the temporary Museum endpoint and that the signed-in account is the generated account. Fail if either check is inconclusive. Keep album and Trash requests on that origin.
- Use an independent browser context for the second account, following the [sharing test](../../web/apps/photos/e2e/share.spec.ts). Give each scenario fresh accounts or a fresh isolated library. The Desktop fixture is worker-scoped, so explicitly manage account changes and avoid relying on earlier tests.
- Keep real account data out of traces. Retain test failure traces, screenshots and a timeline of request paths, results and synthetic IDs. Omit auth headers, encrypted keys and request bodies from custom logs.

## First implementation

Add `web/apps/photos/desktop-e2e/similar-images.spec.ts`. Reuse the [existing Desktop signup, upload and ML consent flow](../../web/apps/photos/desktop-e2e/ignore-people.spec.ts). Start with one private-album case and prove it passes twice on fresh backends before expanding coverage.

Use a small, redistributable fixture with visually identical JPEGs that differ in bytes, for example by changing a JPEG comment. Give copies distinct filenames, known sizes and matching capture metadata. Avoid identical hashes because upload deduplication can collapse the fixture. Use a visually distinct control image. Record the actual file IDs from the test library and verify that the copies have distinct IDs and hashes before scanning.

1. Create albums A and B. Put the larger copy in A and the smaller in B. Add the smaller copy to C as well. Include an unrelated control image in B.
2. Enable ML and wait for the fixture files to have usable indexes. Open **Free up space → Similar images**. Wait for the expected group by filename and verify the selected IDs. Use bounded polling for indexing and sync, with diagnostics on timeout. A missing group is a fixture or scan failure, never a reason to skip the test.
3. Verify **Best copy**, the group count, the selected image count and album details in the preview. Cancel the first **Move to Trash** confirmation and assert zero album-add and Trash requests.
4. Confirm again. Observe successful `/collections/add-files` calls for B and C, a membership pull, then `/files/trash` for the smaller file using an owned source. Check that the keeper is added once per missing album and already-covered albums receive no writes.
5. Wait for the success message and refreshed results. Verify from a fresh sign-in to the same test account that A, B and C contain the keeper exactly once, B still contains the control, and the smaller file appears once in Trash and in no active album. Check that the keeper opens and the removed copy is absent from the next scan. A success toast alone is insufficient.

## Follow-up scenarios

| Case | Setup and required outcome |
| --- | --- |
| Manual choice and scope | Reverse the suggested selection. Switch review filters and tiers, then return. Verify the manual choice persists. Confirm only the checked IDs in the visible groups are trashed. Cancel or deselect all and verify no writes. |
| Multiple retained copies | Keep two images, remove a third from B and C. B already contains one retained image. C contains neither. Add both to C and leave B's existing keeper alone. Verify the group cannot be fully selected. |
| Metadata warning | Give one copy a unique caption or saved location. Verify the warning, empty suggested selection and reason filter. Manually select the copy and verify the confirmation identifies the risk. Cancel and confirm the metadata remains. |
| Favorites and Uncategorized | Explicitly select a favorite. Check the warning and verify no automatic addition to Favorites or Uncategorized. Verify ordinary albums still receive the replacement. |
| Shared album | Have a second account own the target album. Give the Desktop account collaborator access and add its own removable copy there and in an owned album. Confirm the shared-album warning. Verify the second account sees and can open the keeper after syncing. Check that the owned membership supplied the Trash source. Repeat with admin access. |
| Read-only destination | Downgrade the Desktop account to viewer after setup. Ensure the keeper is missing from that album. Confirm that preflight prevents every addition and Trash request, including writes to otherwise writable albums. Verify both accounts retain their original files. |
| Stale selection | Change a selected file's membership or hide the keeper from another session before confirming. Verify the preflight sync blocks removal and prompts a fresh review. |
| Already covered | All affected albums already contain a keeper. Expect no additions, one Trash operation and a verified final sync. |

## Failure and recovery

Exercise the [removal service](../../web/apps/photos/src/services/similar-image-removal.ts) through the UI. First verify that Playwright can observe and intercept the relevant Electron requests. If a request bypasses page routing, use a test-only proxy in front of temporary Museum. Match only the intended endpoint and request number. Record when the fault fired and fail if it never fired. Keep all other requests real.

| Fault | Expected result |
| --- | --- |
| Initial pull fails | No writes. The UI reports a sync failure and requires refresh before retry. |
| Second album addition fails | The first album can retain its successful addition. No Trash request. After refresh, verify the partial state and repeat the selection. Only missing memberships should be added. |
| Addition acknowledged but membership missing | Return an apparent success for one addition without forwarding it. The subsequent real pull must detect the missing membership and block Trash. |
| Trash request rejected before delivery | Replacements remain. The checked originals remain active. A fresh review must permit a retry without duplicate additions. |
| Trash committed but response lost | Forward the request, wait for Museum to accept it, then drop the response. Verify the uncertainty message and reconciliation. The next scan must exclude already-trashed IDs. |
| Partial Trash batch | The [batch limit](../../web/packages/new/photos/services/file.ts) is 1,000. Use a separate large test with 1,001 selected copies across small groups and fail the second request. Verify the first 1,000 in Trash, the last still active and all replacements in place. Retry only the remainder. |

The large case can use deterministic test embeddings inserted into a disposable profile after real uploads if model runtime makes it impractical. Label that run as a seeded-index integration test. Keep real indexing in the first private-album case. A lost response to one request covers uncertain completion, while the large case covers a genuinely partial batch.

## Running and reporting

After implementing the spec, run from `web/` in the disposable checkout.

```sh
npm run test:e2e:desktop -- similar-images.spec.ts
```

Run the full Desktop suite with `npm run test:e2e:desktop` to check for regressions. Report the tested revision, platform, actual cases run, any injected faults and the persistent state verified after fresh sign-in. Record the large case separately if it runs outside the normal suite. Confirm the runner stopped the temporary services and disposed of its profile. A passing isolated run establishes behavior against the tested Museum revision.
