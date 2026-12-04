# Restoring Knowledge on a new Harness

## Install

Use Node.js 24.22.3 or a newer version supported by your chosen Harness release. This release supports Harness 0.2.2-rc.4, 0.2.2-rc.5 and 0.2.3-alpha.3. For the default release channel tested with Knowledge 1.5.0, run these commands on Linux.

```sh
npm install --global @deepseek-ai/dsh@0.2.2-rc.5
curl -fLO https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/download/v1.5.0/dsh-install-knowledge
python3 dsh-install-knowledge
dsh web
```

If DSH is already running, restart that web process and refresh its tab. The Python installer also supports `--restart-service NAME.service` for a Linux user service. `--profile NAME` chooses a different DSH profile. `--check` reads the selected package and version. The installer verifies the release tarball against its SHA-256 receipt, then uses the official DSH plugin command. It scopes pnpm's lifecycle-script setting to that installation. The release includes the compiled host and browser code.

You can also install the tagged tarball through **Plugins → Add plugin** in DSH. If Harness reports a required restart or all three components are off immediately after install, restart DSH and refresh the browser. The Knowledge sidebar opens the full base manager.

## What downloads automatically

On the first activation of a new, unconfigured base profile, Knowledge downloads the two pinned Qwen search models, about 2.22 GB combined. File sizes, SHA-256 and a retrieval probe are checked before they become the search defaults. On supported NVIDIA systems, Knowledge also installs the owner's OCR3 worker and model and qualifies it on a scanned image. On Linux x64 systems that use the compact backend, Knowledge provisions the legacy compact OCR runtime. [Model locations, hardware selection and recovery](managed-ocr3.md)

Open **Settings → Local Models** for progress and to select registered OCR or image-description models. A description-only selection adds figure descriptions to the local transcription. Explicit embedding, reranking and document-provider choices are preserved. A base that already uses managed Ovis can upgrade its OCR independently of its search setup.

After a host restart the installer resumes interrupted work. Select **Retry model setup** after a failure. To pause automatic setup, set `DSH_KNOWLEDGE_AUTO_SETUP=0` on the Harness process or configure `autoSetupLocalModels: false` on the Knowledge service. Manual setup remains available.

Automatic indexing on Linux and Windows x64 distributes passages to qualified, available devices. Expand **Device scheduling** while a base is vectorizing. Foreground DSH inference takes priority. The CPU keeps indexing if device qualification fails. Local Models shows the reason and offers **Retry parallel indexing**. Accelerator availability, passage length and driver support determine which devices participate. [Pinned Qwen files](../src/runtime/weights.json) · [OCR model and runtime manifests](../src/runtime/ocr/runtime-support)

## Recover your data

The release reconstructs the plugin, its model downloads and its default settings. To restore an existing library, export the bases as `.dshkb` files and keep them on storage that survives the wipe. Back up linked source folders separately and reconnect them after restore. Keep account keys, private documents and machine-specific settings in your own backup. The **Uninstall and delete all KBs** action permanently erases the local library.

## Maintainer handoff

The default branch is `plugin-release`. Keep the source, lockfile and compiled `lib/` entries together so installing straight from GitHub works. The release tarball, checksum and standalone installer belong to the same tag. Generate the asset from a clean checkout after rebuilding and run the packed smoke against each supported host.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec tsc --noEmit
pnpm exec vitest run --maxWorkers=1
node build.mjs
node scripts/verify-release.mjs
node scripts/verify-package.mjs
DSH_CMD=/absolute/path/to/dsh node scripts/smoke-packed-install.mjs
npm pack --ignore-scripts
```

The plugin activation hook is in `src/knowledge/index.ts`. Setup state and restart recovery live in `src/host/local-search.js`. The portable search worker qualifies the two Qwen models in `src/host/engine.js`. Device coordination is in `src/host/parallel-index.js` and `src/knowledge/embedding-acceleration.ts`. OCR installation and the scanned-image probe are in `src/host/ocr.js`. The normal automated suite uses isolated fixtures. For a hardware or model manifest change, also use a new `DSH_HOME`, let all model checks finish, import a scanned PDF and confirm **Recall Test** returns its content. Record the host version, backend and remaining platform limits in the release notes. [Restore tests](../tests/automatic-local-setup.spec.mjs) · [Parallel scheduling tests](../tests/parallel-local-index.spec.mjs)
