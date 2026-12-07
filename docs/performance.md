# Performance notes

Measured on the development machine (RTX PRO 5000 + 20-core CPU, local models).

## OCR

- OvisOCR3 warm: 10 pages in ~0.93 s (≈10.8 pages/s); cold first document ~35 s
  (model load).
- tesseract fallback page: 0.6–0.9 s.

## Embeddings and search latency (local Qwen3-Embedding-0.6B, CPU)

Two independent knobs keep interactive hybrid search near one second:

1. **Dedicated query worker.** Search queries embed on their own child process,
   so they never queue behind document-indexing batches. Measured warm hybrid
   on the mixed corpus: **1.3–1.5 s** even while the indexer runs at 300–2000%
   CPU; a small base answers in **0.13 s**.
2. **Rerank candidate cap.** `rerankCandidates` (default 12) bounds the
   cross-encoder pass; the rerank stage now costs ~0.4–0.7 s instead of ~3 s.

Cold first query after a restart is ~3.5 s (both local models load: ~1.2 s
query embedding, ~280 MB reranker).

Lexical search (SQLite FTS5 BM25) needs no model and stays in the
millisecond–low-second range; it is the fallback when embeddings are disabled
or fail.

### Latency budget (warm, large base)

| stage | time |
|---|---|
| ACL (AD mode) | ~0.22 s cached / first probe |
| query embedding (dedicated worker) | ~0.1 s |
| vector + BM25 fusion | ~0.1–0.3 s |
| rerank (12 candidates) | ~0.4–0.7 s |
| total | **~1.3 s** |

### If you need more speed

- Cap `rerankCandidates` lower (8) or set `rerankModel: ''` to skip reranking.
- Use GPU/remote embeddings (`ollama`, `openai`) for larger corpora.
- Keep models hot (`localWorkerIdleTimeoutMs: 0`) so cold loads never appear.

## ACL (AD mode)

- `kinit`: ~54 ms; SMB folder probe: ~0.22 s; decisions cached ~60 s.
- Folder-level probes are the default; `smb.verifyFiles: true` adds per-file
  SHA-256 reads (slower).
- Set `smb.localRoot` on directory bases or probes may deny everything.

## HTTP uploads

- Body limit 128 MiB (≈96 MiB PDFs after base64); larger files need a
  server-side `import-directory` path instead.
