# Performance notes

Measured on the development machine (RTX PRO 5000 + 20-core CPU, local models).

## OCR

- OvisOCR3 warm: 10 pages in ~0.93 s (≈10.8 pages/s); cold first document ~35 s
  (model load).
- tesseract fallback page: 0.6–0.9 s.

## Embeddings (local Qwen3-Embedding-0.6B, CPU)

The embed worker uses all available cores (≈20× CPU) during indexing. While a
large corpus is embedding:

- **lexical** search stays fast (milliseconds);
- **hybrid/vector** queries wait behind document chunks and can take 9–30 s.

This is a CPU-contention limit of local embeddings, not ACL or rerank (the SMB
ACL worker answers in ~0.22 s; rerank ~0.1 s). Options:

1. Use a remote embedding provider (`ollama`, `openai`) for production — query
   embedding then costs one HTTP round-trip.
2. Index during off-hours, then run queries on an idle indexer.
3. Use `mode: "lexical"` for latency-critical interactive search while indexing.

## ACL (AD mode)

- `kinit`: ~54 ms; SMB folder probe: ~0.22 s; decisions cached ~60 s.
- Folder-level probes are the default; `smb.verifyFiles: true` adds per-file
  SHA-256 reads (slower).
- Set `smb.localRoot` on directory bases or probes may deny everything.

## HTTP uploads

- Body limit 128 MiB (≈96 MiB PDFs after base64); larger files need a
  server-side `import-directory` path instead.
