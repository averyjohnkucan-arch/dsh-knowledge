# Status — 2026-12-08 (0.9.1 pre-release)

## Shipped and verified

- **Storage**: document metadata moved to SQLite with one-time migration; 5,000
  document writes in ~350 ms, `knowledge.json` is config-only (~1 KB).
- **OCR**: managed OvisOCR3 installer (pinned hashes, private venv, progress,
  cancel/remove, legacy protection) and Ovis-only OCR routing; fresh-install
  readiness now requires OCR and reports incomplete setup.
- **Embeddings**: optional OpenVINO iGPU worker pinned to `GPU.0` (refuses the
  discrete GPU); 6.1× on a 16-text batch with cosine 0.999981 vs CPU.
- **Citations**: chunk link with sidebar Source scroll + persistent amber
  highlight, blue original link, per-fact prompt; 300/300 API audits located
  the cited passage (250 lexical, 50 hybrid), plus manual browser verification
  on four articles.
- **Retrieval policy**: auto modes every/first/manual, adaptive 1–6 passages,
  DB-first prompt, skills routing for document tasks (verified with a PDF edit
  request that never queried the KB).
- **Access control**: AD mock sign-in, group policies, private bases with owner
  isolation (list/search/raw/uploads) and automated HTTP tests; shared bases.
- **Admin/UI**: usage dashboard (table, pie, bars, sparkline, notifications),
  pipeline progress bars with ETA, notifications store, setup banner.
- **Reliability**: delete cancels in-flight jobs before locking; startup
  rebuilds chunkless file documents; duplicate re-imports count as skipped.
- **Tests**: 838 pass / 3 known environment failures; 0.9.1 pre-release with
  tarball on GitHub (older releases untouched).

## Known limits / open work

1. **50k Wikipedia import**: throughput is ~10 docs/min after the storage fix
   (single-thread parse/chunk + serial iGPU embedding). At 1,570 docs this is
   ~3 days of wall clock. The corpus is test data; the product itself scales
   linearly now.
2. **25 threads × 10 browser validation** has not been completed as a scripted
   matrix; the attempted harness could not reliably create a fresh session via
   DOM control and was stopped. Evidence is the manual cases + 300-query API
   audit.
3. **Page-level OCR/PDF progress** is document-level only; true page counters
   need a streaming page protocol in the Ovis worker.
4. **Real AD DC and live Microsoft tenant** are not available; Samba backend and
   Graph ingestion are covered by mock/fixture tests only.
5. **Chunkless legacy docs**: a startup reindex was cancelled to prioritise the
   import; those documents need one reindex pass before final accept.
6. **Session UI automation**: creating a session through DOM clicks is not
   reliable in this build; use the API or human interaction for matrix runs.
