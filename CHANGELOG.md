# Changelog

## 2.0.0

Ground-up rebuild of the knowledge plugin on the upstream baseline.

- **Ingestion** — one pipeline for uploads, folder sync and SharePoint:
  parse → Markdown → heading-aware chunks with page/character provenance →
  embeddings → index. Statuses: pending / parsing / indexing / ready / failed.
- **OCR** — PDF text layers via pdf.js; pages without text rasterized with
  mupdf and OCR'd by tesseract.js or an external endpoint; the managed
  **OvisOCR3** pipeline is supported end-to-end (whole-PDF requests, page
  results, partial-page review warnings) and auto-discovered from the v1
  install.
- **Auth** — `none`, `local` (scrypt admin password), `ad` (Kerberos kinit +
  Samba LDAP nested group policy). Sessions on HttpOnly cookies; switching
  mode clears sessions.
- **Per-user permissions** — folder bases are checked against SMB3 ACLs with
  the user's own ticket (digest-verified, 60 s cache); SharePoint bases use
  the ACL snapshot recorded at sync. Retrieval filters candidates before
  ranking and re-checks the winners.
- **Sources** — internal uploads, external folders (periodic reconcile), and
  SharePoint/OneDrive via Microsoft Graph delta sync (app-only) with
  permission snapshots.
- **Shared bases** — admins mark a base available to everyone; access checks
  are skipped for it without exposing private bases.
- **Real AD validation** — verified end to end against a local Samba AD DC
  (Kerberos kinit, nested groups, SMB3 ACL denial/allow, shared-base toggle).
  Reproducible recipe in `docs/ad-lab.md`.
- **Retrieval** — FTS5 BM25 + vector cosine fused by weighted RRF, optional
  remote reranker, token/threshold controls, exact citation links.
- **ACL strategies** — prefilter and postfilter permission checks, selectable
  per search (default postfilter); benchmarked with identical results
  (postfilter ~45% lower p50 when most documents are visible).
- **Performance** — per-search chunk→document cache; fewer repeated SQLite
  lookups during access filtering.
- **Panel** — bases, documents, import, sync, search, source viewer with
  verified highlight and pulse, sign-in, settings.
- **Tools** — `knowledge_search`, `knowledge_read_document`,
  `knowledge_list_bases`, `knowledge_stats`.
- **Migration** — reads v1 `<DSH_HOME>/storages/knowledge.json` overrides;
  leaves the v1 database untouched.
- **GPU-aware OCR fallback** — free-VRAM preflight, startup timeout,
  per-document fallback to tesseract or an external endpoint with a cooldown.
- **Tests** — 42 unit/integration tests (chunking, store, parse/OCR, retrieval,
  ACL, AD mock, folder sync, SharePoint fixture server with delta paging and
  permission snapshots, migration, citations).
- **Graph endpoints** — `sharepoint.baseUrl` / `tokenUrl` for sovereign clouds
  and local test servers; absolute `http(s)` delta links are handled.
