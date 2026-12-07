# Release checklist — 2.0.0

Artifacts in this directory:

- `dsh-knowledge-2.0.0.tgz` — installable bundle (contains `lib/`, `src/runtime/`,
  locales, icon and docs).
- `lib/` — built host entries (`lib/knowledge`, `lib/tool-knowledge`) and the
  browser bundle (`lib/client.js`).
- git tag `v2.0.0` on the initial commit.

## Install on a fresh profile

```bash
dsh plugin --profile <name> add /absolute/path/dsh-knowledge-2.0.0.tgz
```

The profile's `pnpm-workspace.yaml` must allow the tesseract.js install script:

```yaml
allowBuilds:
  tesseract.js: true
```

Then add `@deepseek-ai/dsh-web-app` to the profile's `dsh.profile.bundles` if
the profile is not a web profile, and boot:

```bash
dsh <profile> --port 3093 --no-open
```

## Publish

This environment has no GitHub or npm credentials, so pushing is intentionally
left to the operator:

```bash
# GitHub (fork or new repository)
git remote add origin git@github.com:<owner>/dsh-knowledge.git
git push -u origin main --tags

# npm (only the package owner can publish dsh-knowledge)
npm publish --access public
```

`package.json` keeps `"private": true` so an accidental publish cannot happen;
remove it for a deliberate npm release.

## Verification performed

- 39 unit/integration tests (`node --test tests/*.test.mjs`) pass.
- Fresh profile **kb2test** (linked source): boot, panel, base creation, folder
  sync, PDF text-layer import, search, source viewer highlight, AD mock sign-in
  with per-user SMB filtering, permission-separated settings access.
- Fresh profile **kb2pkg** (packed tarball): boot, API status, bundle rows
  active; no version-exemption warnings.
- Panel settings round-trip (`docs/screenshots/settings.jpeg`): auth mode,
  embedding, OCR provider (tesseract/Ovis), Ovis model dir, chunking and ACL
  mode render and save; `topK`/`aclMode` verified through the API.
- **SharePoint full stack**: fixture Graph server exercises token, delta
  paging, content download, permission snapshots and per-user filtering.
- **Real AD domain**: Samba AD DC + Kerberos + SMB shares; alice (KB-Readers)
  sees Engineering and is denied HR; bob (KB-Admins) sees both; marking HR
  shared lets alice in. `docs/ad-lab.md` has the recipe.
- Real OvisOCR3 pipeline: scanned PDF → Markdown with page anchors, 34.6 s
  first-document latency (model startup), warm worker after.
- OCR: mupdf render + tesseract.js smoke test on a rendered page.
- Automated AD end-to-end (`scripts/ad-e2e.mjs`): sign-in, group resolution,
  allowed/denied searches, shared-base toggle — all pass against the lab.
- ACL strategy benchmark (`scripts/benchmark-acl.mjs`): prefilter vs
  postfilter, identical results, postfilter ~45% lower p50 at 60% visibility
  (see `docs/benchmarks.md`).

## Not verified here

- A real domain controller (Kerberos kinit + Samba LDAP/SMB) — the Samba
  backend is implemented and documented but needs a domain to exercise.
- A live SharePoint tenant (Graph app-only token, delta, item permissions) —
  covered by a fixture test, not by a real tenant.
- Local ONNX embeddings from v1 are out of scope for 2.0.0.
