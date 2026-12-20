# DSH Knowledge review handoff

The starting commit for this follow-up is [fdf9c1cd](https://github.com/averyjohnkucan-arch/dsh-knowledge/commit/fdf9c1cd5fc2e1331f95aadb8be02ae8dd878ca1). Review the source on `main`, including the 19-file working change described in the second review. Record `git rev-parse HEAD` before running tests. The version field still reads `3.0.0-rc.2`. Previously downloaded archives may contain earlier code.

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
