# Managed OvisOCR3 in Knowledge

Knowledge 1.5.0 defaults to OvisOCR3 v0.1.0 for managed OCR on the validated NVIDIA configuration. Its `card-rolling16` profile uses the model card’s document prompt, image processing and decoding settings. The worker can process up to 16 pages concurrently. [OvisOCR3 release](https://github.com/averyjohnkucan-arch/ovis-ocr3-pipeline/releases/tag/v0.1.0) · [Published model card](https://huggingface.co/ATH-MaaS/OvisOCR3)

## Installation and upgrade

Install the tagged Knowledge package in **Plugins → Add plugin** and enable it. If Harness lists native packages for approval, review that list in the install dialog. Restart Harness when it requests a restart. The host starts provisioning as soon as the Knowledge service activates. The Knowledge manager and **Settings → Local Models** show current progress.

On a new profile, the portable Qwen embedding and reranking models are qualified first. A profile that already uses managed Ovis can upgrade OCR with its existing search provider. A base or service with another explicitly selected document processor continues using it. A registered OCR reader or description model still takes precedence for its selected task.

## Files and provenance

The plugin release pins a fork commit, worker wheel, model manifest, selected pipeline profile and hardware requirements. The worker and model payloads come from the owner's GitHub release. Python and inference libraries come from their package distributors. A runtime lock supplied by the pipeline release is downloaded from its pinned commit and verified before the managed environment is populated. The original model is ATH-MaaS/OvisOCR3 at revision `5b252386ba615bd464a5a26597560eaba87dae5c`. Its BF16 `model.safetensors` is 1,706,030,528 bytes and its upstream SHA-256 is `aa2311c6b22b07cf3afe9aac6e8bcb02a2b19dd8671b2a91d0b144071577e600`. [Knowledge's exact release pins](../src/runtime/ocr3/release.json) · [Upstream model revision](https://huggingface.co/ATH-MaaS/OvisOCR3/tree/5b252386ba615bd464a5a26597560eaba87dae5c)

The managed root is `$DSH_HOME/storages/knowledge-markdown-v1/ocr/ocr3`. Harness uses `~/.dsh` when `DSH_HOME` is unset. Model files live under `models/<upstream-revision>/`. The wheel and Python environment have separate directories keyed by the worker digest. Knowledge records the active worker only after the fork's installation, runtime check, and a real scan that reads `4827`.

To reuse weights on another disk, set `DSH_KNOWLEDGE_OCR3_MODEL_DIR` to the directory containing `model.safetensors` and the model support files before starting Harness. The installer also checks the fork's `OVIS_OCR3_MODEL_DIR`, its default cache, and the pinned Hugging Face snapshot. Matching files are linked individually. The model lock and receipt live on the managed side. A matching final file in the managed layout is accepted directly. A pre-existing Python environment can be selected with `DSH_KNOWLEDGE_OCR3_PYTHON`; the fork's runtime check and scan still run.

## Recovery and stored documents

If setup is interrupted, restart Harness or use **Retry model setup**. The fork verifies completed download parts and the complete model before installation finishes. An existing file at the final model path with a different SHA-256 produces an error. Correct the link or move the mismatched private file aside and retry. The older Ovis runtime has a separate layout and continues serving existing selections while its replacement qualifies. The runtime keeps document Markdown, source links and settings in the existing Knowledge stores. A deliberate rebuild can apply the new parser to an existing scan.

The per-document processing record identifies the OCR3 release, selected profile and upstream revision. Page citations use the offsets in the actual saved Markdown. The fork provides separate document, chart-data and figure-caption tasks. Its release notes document the tested chart input and result. Choosing a registered image-description model in Harness continues to use that model for figure descriptions.

## Maintainer verification

Run the following checks from the release checkout. The release check rejects a missing OCR3 pin.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec tsc --noEmit
pnpm exec vitest run --maxWorkers=1
node build.mjs
node scripts/verify-build-policy.mjs
node scripts/verify-package.mjs
node scripts/verify-release.mjs --tag v1.5.0
```

Install the published package link in a fresh, isolated Harness profile. Capture the first real model payload, stop that host and verify that the installer closed the partial. Link the canonical file at the final model path, check its byte count and SHA-256 and compare its MD5 with the locally computed MD5 in the fork's manifest. Run the ordinary installer again and record its skip message. Import the supplied scan, verify the backend and revision in document evidence, restart the host and search for the recognized text. [Published Knowledge releases](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases)
