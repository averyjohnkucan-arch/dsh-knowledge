# dsh-knowledge v2 — design

A clean rebuild of the knowledge-base plugin for DeepSeek Harness (DSH).
Baseline: upstream `Soren-ABT/dsh-knowledge` 0.6.0-beta.1. New architecture and
code; the v1 config is migrated, not carried.

## Goals

1. **Automatic OCR ingestion** — PDFs (and scanned pages) become Markdown before
   indexing, with page-anchored provenance so citations can point at the source.
2. **Real authentication** — local admin password or Active Directory (Kerberos
   `kinit` + LDAP groups), with sessions on the same origin.
3. **Per-user permissioned retrieval** — a signed-in user only ever sees
   passages they could open on the underlying folder share or SharePoint site.
4. **Folder and SharePoint sources** — point a base at a folder tree or a
   SharePoint drive; new/changed/deleted files reconcile.
5. **Reuse of existing settings** — read the v1 `knowledge.json` and the model
   cache directory; no v1 code, no v1 database lock-in.
6. **Clean, testable architecture** — small modules, a single SQLite store, an
   injectable clock/HTTP/AD backend, tests at every boundary.

## Package shape

```
dsh-knowledge@2.x  (bundle)
├─ knowledge        host service: store, ingest, retrieval, auth, sources, HTTP
├─ tool-knowledge   model-facing tools (search, read, bases, stats)
└─ ui-knowledge     client panel (sidebar action + overlay + settings)
```

The browser bundle is a factory script for `window.__ModuleLoader__`
(id = package name), built with esbuild exactly like v1.

## Storage

One SQLite database (`<DSH_HOME>/storages/knowledge.sqlite`) plus a raw-source
directory (`<DSH_HOME>/storages/knowledge-raw/`). Tables:

| table | purpose |
|---|---|
| `bases` | id, name, kind (`internal`/`folder`/`sharepoint`), per-base config, source descriptor |
| `documents` | provenance (source key, relative path), status, hashes, page count |
| `chunks` | text, heading path, page range, token count, content hash |
| `chunk_fts` | FTS5 (trigram) lexical index |
| `vectors` | chunk id → dim + Float32 blob |
| `acl` | SharePoint item → principal → permission snapshots |
| `sessions` | auth sessions (local and AD) |
| `audit` | sign-ins, imports, searches (best-effort) |

## Ingestion pipeline

```
source file ─▶ parse (text layer / OCR) ─▶ Markdown ─▶ chunk ─▶ embed ─▶ index
                    │                         │
                    └─ page markers ──────────┴─ page provenance
```

- **PDF**: pdfjs text layer per page; pages with little/no text are rasterized
  with mupdf and OCR'd (tesseract.js by default, or an external OCR endpoint),
  producing Markdown with `<!-- page: N -->` anchors.
- **Office**: docx (mammoth→turndown), pptx/xlsx/epub (jszip + XML → Markdown).
- **Text/Markdown/HTML**: normalized; HTML via turndown.
- **Chunking**: heading-aware, token-budgeted (default 800/100), never splits
  a code fence; keeps page range and heading path.
- **Embedding**: OpenAI-compatible `/embeddings`, Ollama, or none (lexical
  only). Batched, retried, hash-cached.
- **Status**: `pending → parsing → indexing → ready | failed`, with an error
  message and retry.

## Retrieval

`auto`/`hybrid` = FTS5 BM25 + vector cosine fused by weighted RRF (k=60),
optional remote cross-encoder rerank, then a token budget. `lexical` and
`vector` modes force one lane. ACL filtering is applied **before** ranking
(pre-filter) and re-verified on the final hits; a benchmark endpoint reports
timings for pre-filter vs post-filter.

## Authentication & permissions

- `authMode`: `none` (trusted local), `local` (admin password), `ad`.
- Local: scrypt hash of the admin password, HttpOnly session cookie.
- AD: `kinit` obtains a ticket; LDAP (Samba python worker) resolves nested
  group membership; an operator-supplied policy file maps groups to
  permissions (`read`, `settings`, `sync`, `models`, `policy`).
- Folder bases: each hit is verified against SMB ACLs with the user's ticket
  (Samba worker, SMB3, signing+encryption), by opening the file and comparing
  its SHA-256 with the indexed digest. Results cache for 60 s per user/doc.
- SharePoint bases: item permissions are snapshotted at sync (`acl` table) and
  matched against the user's transitive groups (`memberOf` via Graph, cached).
- Dev/mock: `authMode: ad` with `adBackend: mock` uses a JSON principal map so
  the whole flow is testable without a domain controller.

## SharePoint

App-only Microsoft Graph client (tenant/client/secret). Delta sync over
`/sites/{site}/drive/root/delta`, download via `@microsoft.graph.downloadUrl`,
permissions via `/drives/{drive}/items/{item}/permissions`. All HTTP goes
through an injectable `fetch` so tests run against a fixture server.

## Migration from v1

- Read `<DSH_HOME>/storages/knowledge.json` → global overrides
  (`ocrEnabled`, `keepInternalMarkdown`, `documentProcessorProvider`).
- Reuse `localModelCacheDir` and the configured OCR/embedding model names.
- v1 chunk database is left untouched; v2 builds its own index on first sync.
