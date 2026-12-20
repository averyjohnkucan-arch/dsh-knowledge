# DSH Knowledge review handoff

The starting commit for this follow-up is [fdf9c1cd](https://github.com/averyjohnkucan-arch/dsh-knowledge/commit/fdf9c1cd5fc2e1331f95aadb8be02ae8dd878ca1). Review the source on `main`, including the 19-file working change described in the second review. Record `git rev-parse HEAD` before running tests. The version field still reads `3.0.0-rc.2`. Previously downloaded archives may contain earlier code.

## Follow-up to the review of `707675ea`

Use the commit ID for each independent audit. The [previous snapshot](https://github.com/averyjohnkucan-arch/dsh-knowledge/tree/707675ea496482960663a28644ff4f48740d9f85) predates the following repairs.

| Finding | What to verify | Regression coverage |
| --- | --- | --- |
| 1–3 | Both a hidden base and a missing base return 404 on source reassignment, directory creation and a base-specific processor check. No side effects should occur. | [HTTP access tests](tests/auth-http.spec.ts) |
| 4–5 | Missing principal-aware listing and search methods deny access. The HTTP route must never substitute a service account. | [Route implementation](src/knowledge/http.ts) and HTTP access tests |
| 6 | Retrying an indexed delete after a metadata-only deletion removes orphan chunks and cached vectors. A paged sweep preserves a replacement with the same identifiers and a new revision. | [Generation tests](tests/document-generations.spec.ts), [chunk tests](tests/chunkdb.spec.ts) |
| 7 | Built-in model downloads and cold cache loads check SHA-256 before native loading, including same-size, same-time substitutions. A running session reuses the already loaded model. Operator-supplied custom models require operator trust. | [Session tests](tests/local-session-options.spec.ts), [download tests](tests/model-hub-download.spec.ts) |
| 8 | Public requests check literals and the whole DNS answer and refuse automatic redirection. Explicitly configured local providers retain LAN access. The Vitest environment has no role in the decision. | [Transport tests](tests/net.spec.ts), [URL import tests](tests/url-document.spec.ts) |
| 9 | App-only Graph and token endpoints require HTTPS except for loopback emulators. Reject insecure settings before sending credentials. | [SharePoint tests](tests/sharepoint.spec.ts) |

The gateway checks Host and Origin for readiness probes and replaces forwarded headers. KB downloads request fresh ACL decisions. The [installer](scripts/install-plugin.sh) requires a trusted digest unless the operator explicitly opts out. The [deployment guide](deploy/packaging/README.md) covers Docker selection. OCR3 checks redirect destinations and reconstitutes its bootstrap tool from verified bytes. The five MinerU YAML files were verified against the recorded sizes and Git blob IDs at the same pinned revision and now use SHA-256. Pinned public downloads connect directly to validated addresses. Check egress requirements on proxy-only networks.

The three Intel driver packages remain in the source tree so offline Ubuntu installations continue to work. The [installer](scripts/npu-driver/install.sh) verifies the exact copies before installation and the npm pack gate excludes them. Replacing them with release downloads would change offline installation. Splitting the large service module and its test harness is separate refactoring work. The bounded SQLite checkpoint shutdown wait remains in place to prevent reopening retired files. A local admin account retains its per-account throttle alongside IP limits.

## Follow-up test record

| Check | Outcome and response |
| --- | --- |
| First combined run during edits | 3,910 passed, 81 failed, one skipped and four unhandled errors. Removing the implicit DNS exception exposed fake endpoints that lacked a resolver. The run also caught two in-progress storage and model tests. |
| Provider fixtures | 529 passed and one skipped across ten suites. A separate seven-suite check reported 159 passes, seven failures and nine asynchronous errors. The Ollama tests now wait for actual transport startup and the embedding fixtures provide explicit DNS. |
| Second combined run during edits | 4,008 passed, one failed and one skipped. The new partial-download test caught truncation before a hard-link check. The corrected implementation checks the open handle before truncation. The subsequent targeted run passed 46 tests. |
| Other local checks | TypeScript, both builds, 59 standalone tests, package verification, retrieval benchmark, guide validation and ten worker checks passed. The embedding and reranking smoke tests also passed using genuine pinned weights, with a loopback mirror for the reranker. |
| Hosted checks | The [first extended matrix](https://github.com/averyjohnkucan-arch/dsh-knowledge/actions/runs/50580449223) passed all Node quality checks and native Ubuntu and macOS. It exposed a Windows tar path issue, a managed Python provisioning issue and an embedding smoke protocol mismatch. Use the workflow results for the commit being audited to check the rerun. |
| [ffc3d7eb](https://github.com/averyjohnkucan-arch/dsh-knowledge/tree/ffc3d7eb7a0960c1e2bf246c1ef0517f05c769d4) | All 166 local Vitest files passed with 4,017 passes and one platform skip. The standalone suite passed 59 of 59, and Python passed 24 of 24. The [extended workflow](https://github.com/averyjohnkucan-arch/dsh-knowledge/actions/runs/50581535016) passed all three real embedding and reranking checks and both managed MinerU checks. One Windows fixture removed its home while a SQLite resume guard was open. The fixture now disposes the plugin before removing the directory, including when an assertion fails. |

The [parallel Windows run](https://github.com/averyjohnkucan-arch/dsh-knowledge/actions/runs/50581527680) reproduced the same guard contention. Two integration cases also exceeded Vitest's five-second limit across multiple operations. Their overall test budgets now include setup and teardown. The individual PDF reads still have three-second deadlines and the import recovery waits keep their original bounds.

## Review priorities

| Area | Behavior to verify | Starting points |
| --- | --- | --- |
| Authentication | Omitted mode starts in password setup. Direct unauthenticated administration requires explicit opt-in. Missing identity, visibility or filtering methods deny access. Configured HTTPS origins mark both cookies Secure. | [HTTP routes](src/knowledge/http.ts), [auth tests](tests/auth-http.spec.ts) |
| Gateway | Only configured IP hops can supply client addresses. The gateway limits and forwards the same client address. Two clients behind a trusted hop each get their own bucket. | [Gateway](deploy/web.mjs), [gateway tests](deploy/tests/gateway-security.test.mjs) |
| Publication and deletion | Checkpoints accumulate within one build attempt, even when embeddings finish out of order. A new attempt replaces old rows. Publishing checks indices and encoder consistency. A yielding delete reads remaining identities through a SQLite snapshot. Targeted orphan cleanup leaves unrelated documents alone. | [Storage](src/knowledge/chunkdb.ts), [generation tests](tests/document-generations.spec.ts) |
| Downloads | Review special-address filtering, model revision and digest checks, worker release before cleanup, signed MinerU URL scope, and public-address checks on each allowed Hub CDN hop. Custom mirrors must return model bytes directly. | [Model runtime](src/knowledge/local-model-runtime.ts), [managed downloads](src/knowledge/mineru-download.ts), [tests](tests/mineru-managed-lifecycle.spec.ts) |
| Installation | Registry manifests accept portable basenames. Embeddings, managed MinerU and OvisOCR3 install hash-locked dependencies. OCR installation commands have deadlines. OCR and GPU utilities use absolute paths. The plugin installer prints the computed digest when no trusted hash was provided. | [Installer tests](tests/installer-policy.spec.mjs), [OvisOCR3](tests/ocr3-installer.spec.ts), [deployment](deploy/packaging/test/install.test.mjs) |
| Panel | Readers can open a library by keyboard without management actions. Tab yields to visible portal menus and native dialogs. PDF preview uses revision-bound page images and offers the original as a download. | [Panel tests](tests/panel-interaction.spec.mjs), [focus handling](src/ui/client/panel-escape.ts) |

## Reproduction

Use a fresh profile, Node 24.9 or later in the 24.x series, and pnpm 11.7.0. Follow the repository's [setup instructions](CONTRIBUTING.md). The server tests need the compiled bundles. The Python scan integration requires Poppler, pypdfium2, ReportLab, Pillow and NumPy.

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build:server
pnpm exec vitest run --maxWorkers=4
pnpm run test:server
python3 -B -m unittest discover -s benchmarks/grounding -p "test_*.py"
pnpm run audit:prod
node scripts/check-guides.mjs
node scripts/verify-package.mjs
node deploy/pack-chat.mjs
node deploy/pack-server.mjs
node scripts/verify-release.mjs --self-test
```

## Local verification on 2026-12-19

Each row is a separate full Vitest run. Test counts grew as regression cases were added. The skip in each run covers Windows-only path casing.

| Checkpoint | Passed | Failed | Skipped | Follow-up |
| --- | ---: | ---: | ---: | --- |
| Authentication default | 3,903 | 30 | 1 | Explicitly select trusted-local mode in fixtures that require anonymous access. |
| Authentication transition | 3,936 | 1 | 1 | Recheck missing authentication against the updated route in a fresh process. |
| Combined changes | 3,940 | 7 | 1 | Exercise the reader menu, provide the fixture GPU utility explicitly and supply identity in preview doubles. |
| Storage validation | 3,959 | 1 | 1 | Enforce encoder consistency on publication. Allow migration to inspect old checkpoint labels. |
| Final | 3,961 | 0 | 1 | All 164 files passed. |

Additional checks passed on Linux. TypeScript and both builds passed, as did 56 server tests and 24 Python tests. The first Python interpreter skipped the scan integration. The rerun used the required libraries. The production dependency gate reported zero high or critical advisories. The guide, plugin archive, bridge package, standalone archive and release self-test checks passed.

The managed MinerU 4.0.6 installation and `pip check` passed in a temporary Linux CPython 3.12 environment. Dependency resolution also passed for Linux and Windows x86-64 targets on CPython 3.10 through 3.14. The OvisOCR3 wheel resolution covered 199 package versions, matching the upstream list. The Linux Python 3.14 embedding lock covered 20 packages. These resolution checks do not exercise GPU inference.

## Cross-platform follow-up

The [first hosted run](https://github.com/averyjohnkucan-arch/dsh-knowledge/actions/runs/50579665760) exposed differences from the Linux development machine. The OCR cache test now supplies its own language inventory. The watch test closes both ends of its in-memory transport. The suite uses canonical temporary paths and releases the HTTP fixture's SQLite handles before cleanup. Windows model copies use writable file handles for flushing and retain the originals if the directory flush is unavailable.

The initial rerun of seven affected suites on Node 22.19 passed all 441 cases using an aliased temporary directory. The local packed install on DSH 0.2.2-rc.5 passed setup, unauthenticated library denial, and removal. Check the [latest main workflow](https://github.com/averyjohnkucan-arch/dsh-knowledge/actions/workflows/ci.yml?query=branch%3Amain) for the exact revision under review. The real model and managed MinerU jobs require a manual dispatch.

## Deployment decisions and limits

- Check [authentication and upgrades](docs/authentication.md#upgrades-and-reverse-proxies). Existing explicit `none` settings survive. Require `local` or `ad` behind every proxy. A plain NAT that supplies no separate client addresses still shares a login bucket.
- An ordinary combined Harness call has a service identity. AD model reads are limited to content visible to that service. For per-reader answers, use signed-in [split delegation](deploy/README.md#chat-and-source-viewer-contract) and verify the permissions of two distinct users in the target environment.
- The delegated OneDrive connector has one active session per indexer process. Its owner must disconnect or the grant must expire before another user can connect. Multi-user delegated connections remain outside this change.
- The panel tests run in a simulated DOM. Validate the target desktop shell, Windows file handles, live AD, SMB, Graph, hardware acceleration and end-to-end inference at the deployment site.
- Earlier frozen retrieval checks at the starting revision still had incomplete answers. Lexical top six returned 13 complete, nine partial and one miss across 23 answerable cases. The mixed-library run returned five complete and three partial across eight cases. Those private corpora were not rerun for this follow-up. Treat retrieval quality as a separate acceptance gate.
