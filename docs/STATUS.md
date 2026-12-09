# Status — 2026-12-08 (0.9.3 pre-release)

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
- **Access control**: real Samba AD validated end-to-end on 0.9.1 (Kerberos
  login, SMB ACL allow/deny, fail-closed hidden documents); group policies,
  private bases with owner isolation and automated HTTP tests; admin-created
  bases are shared catalogue entries.
- **Security**: reader-supplied base config can no longer set provider/model
  URLs; ownership takeover via PATCH rejected; constant-time credentials,
  auth throttling, 2 MiB control bodies, loopback-only first-run setup.
  An administrator can still explicitly mark another user's private base as
  shared, which makes it a catalog entry readable by every reader — a
  deliberate, audited admin action rather than an implicit access path.
- **Admin/UI**: usage dashboard (table, pie, bars, sparkline, notifications),
  pipeline progress bars with ETA, notifications store, setup banner.
- **Reliability**: delete cancels in-flight jobs before locking; startup
  rebuilds chunkless file documents; duplicate re-imports count as skipped.
- **Install**: fresh profile installs without interactive build approval using
  `allowBuilds: {onnxruntime-node: false, protobufjs: false}`; packaged
  install → boot → base → import → search verified.
- **Tests**: 843 pass / 3 known environment failures; 0.9.3 pre-release with
  tarball on GitHub (older releases untouched).

## Known limits / open work

1. **50k Wikipedia import**: throughput is ~14 docs/min after the storage fix
   and length-ordered iGPU batching (single-thread orchestration + serial
   embedding). The corpus is test data; the product itself scales linearly.
2. **25 × 10 validation**: completed through the DSH session HTTP API
   (25 sessions, 10 questions each, real model turns): 250/250 turns produced
   knowledge-base citation links, and sampled citation URLs return HTTP 200.
   Sidebar scroll/amber-highlight behavior was verified manually on four
   articles rather than in the scripted run.
3. **Page-level OCR/PDF progress** is document-level only; true page counters
   need a streaming page protocol in the Ovis worker.
4. **Real AD DC revalidated on this build**: a Samba AD DC was started and the
   Kerberos/SMB path exercised end-to-end on 0.9.1 — alice (KB-Readers) listed
   and searched her SMB-permitted base while the HR base was hidden and its
   documents denied (`hidden: 1`); bob (KB-Admins) could search it. A live
   Microsoft tenant for SharePoint/OneDrive remains unavailable (Graph is
   fixture-tested).
5. **Chunkless legacy docs**: a startup reindex was cancelled to prioritise the
   import; those documents need one reindex pass before final accept.
6. **Session UI automation**: creating a session through DOM clicks is not
   reliable in this build; use the API or human interaction for matrix runs.
7. **Host-owned metrics**: first-token latency, model tokens-per-second, and
   chat queueing belong to the DSH LLM and turn scheduler. The plugin reports
   search count/tokens/latency, storage, per-user usage, and import queue
   position/ETA; it does not report the first two chat metrics.
