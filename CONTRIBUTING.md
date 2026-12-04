# Contributing to dsh-knowledge

Thanks for improving dsh-knowledge. The plugin follows DeepSeek Harness (DSH)
closely, so a reproducible DSH compatibility anchor is part of the development
environment rather than an optional extra.

## Development setup

Use Node.js 24.22.3 and pnpm 11.7.0. The fork develops against the published Harness RC5 packages. Its host matrix also covers the newer 0.2.3 alpha. Use the checked-in lockfile and rebuild the tracked JavaScript for an installable GitHub checkout.

```sh
git clone --branch plugin-release https://github.com/averyjohnkucan-arch/dsh-knowledge.git
cd dsh-knowledge
pnpm install --frozen-lockfile --ignore-scripts
```

The [restoration handoff](docs/restore-and-handoff.md) describes the host and packaging checks. For managed OCR changes, the [OCR3 verification guide](docs/managed-ocr3.md) also covers first activation, linked models, a real scan and retrieval after restart.

## Required checks

Run the checks relevant to your change before opening a pull request:

```bash
npm run verify:workspace
npm run typecheck
npm test
npm run build
npm run benchmark
npm run audit:prod
npm run verify:package
```

The workspace check is dependency-free and should run before `pnpm install` in
clean environments. It rejects missing or non-boolean native build decisions.

`npm run release:check` is the maintainer's final, non-publishing release gate.
It expects a clean Git working tree and never creates a tag, pushes, or
publishes to npm.

Changes involving paths, workers, native dependencies, OCR, SQLite, process
lifecycle, or installation must be tested on both Windows and Linux. Do not
download model weights in ordinary automated tests; isolate real-model checks
as an explicitly documented validation step.

## Pull requests

- Keep each pull request focused on one problem.
- Add regression coverage for behavior changes and bug fixes.
- Update both English and Chinese user documentation when user-visible
  behavior changes.
- Explain compatibility, security, storage migration, and release-note impact.
- Do not commit generated tarballs, model files, caches, credentials, or local
  DSH profiles.
- Treat lower retrieval benchmark scores as a behavior change that requires an
  explanation, not as a baseline file to update silently.

The maintainer publishes the tagged source, built tarball, SHA-256 receipt and standalone installer to the fork’s GitHub Releases. Use the trusted release account after the package and installation checks pass.
