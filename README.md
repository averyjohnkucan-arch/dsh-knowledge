# dsh-knowledge v2

A clean rebuild of the DeepSeek Harness knowledge-base plugin.

## What it does

- **Bases** — internal (uploads), external folder, SharePoint or OneDrive.
  Folder and graph-backed bases reconcile new, changed and deleted files.
  An admin can mark a base **shared** so every signed-in reader can use it
  without per-file ACL checks.
- **OCR ingestion** — PDFs are split into pages; pages without a usable text
  layer are rasterized and OCR'd (tesseract.js locally, or an external OCR
  endpoint), producing Markdown with `<!-- page: N -->` anchors before the
  document is chunked or indexed.
- **Hybrid retrieval** — FTS5 BM25 and vector cosine fused by weighted RRF,
  optional remote reranking, with exact character offsets for citations.
- **Authentication** — `none` (trusted local), `local` (admin password), or
  `ad` (Kerberos `kinit` + LDAP group policy).
- **Per-user permissions** — in AD mode, retrieval checks each candidate
  against the user's SMB ACLs (folder sources, digest-verified) or the
  SharePoint permission snapshot, so a search only returns what the user can
  open.
- **Panel** — sidebar action, base/document management, search, source viewer
  with verified highlight, settings.

## Requirements

- DeepSeek Harness 0.2.2-rc.x with Node 24.9+.
- Optional OCR: nothing to install (tesseract.js weights download on first
  use), an external OCR endpoint, or the managed **OvisOCR3** pipeline
  (auto-discovered from the v1 plugin's install, or configured explicitly).
- Optional AD: `krb5-user`, `python3-samba`, a working `krb5.conf`, domain
  controller reachable over LDAP, and SMB shares with Kerberos.
- Optional SharePoint: an Entra app registration with Sites.Read.All (or
  selected-site) application permissions.

## Install

```bash
dsh plugin --profile <profile> add /path/to/kb-v2
# or from a packed tarball
dsh plugin --profile <profile> add ./dsh-knowledge-2.0.0.tgz
```

Restart the profile, refresh the page, open **Knowledge** at the bottom of the
sidebar.

## Configuration

Deployment defaults live in the `knowledge` row of `cordis.patch.yml`; the
panel persists runtime overrides. Authentication (`authMode`) is read from the
configuration; AD bases read an operator-supplied file at `adConfigPath`:

```json
{
  "realm": "CORP.EXAMPLE",
  "domainController": "dc01.corp.example",
  "groupPolicyFile": "/var/lib/knowledge-policy/groups.json",
  "sessionMinutes": 10
}
```

Group policy maps AD groups (sAMAccountName or SID) to capabilities:
`read`, `settings`, `sync`, `models`, `policy`.

Folder bases may carry SMB coordinates (`server`, `share`, `prefix`) for ACL
checks; without them the base is readable by anyone who can reach the reader.

## ACL modes

`aclMode: postfilter` (default) ranks first and checks only until enough
visible hits are collected; `aclMode: prefilter` checks the whole candidate pool
before ranking. See [docs/benchmarks.md](docs/benchmarks.md). See [docs/benchmarks.md](docs/benchmarks.md).

## Limitations (v2.0)

- The Intel iGPU is not an OCR backend (Ovis is CUDA-only; use an external
  OCR endpoint for iGPU inference).
- Local ONNX **embeddings** from v1 are not ported; embeddings use an
  OpenAI-compatible endpoint or Ollama. OCR supports tesseract.js, an external
  endpoint, and the tuned OvisOCR3 pipeline.
- SharePoint ACLs match Entra object ids/groups; on-prem AD SIDs are not
  translated automatically.
- `tools` run as the Harness owner (no per-user ACL), because tool calls have
  no browser session.
- The web panel is the only UI; there is no separate reader server mode yet.
