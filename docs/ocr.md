# OCR pipeline

Every file is converted to Markdown before chunking:

```
PDF ──► text layer (pdf.js)
   └── pages with less than ocrMinTextChars ──► render (mupdf, 200 dpi)
                                            └──► OCR ──► page text
Markdown with `<!-- page: N -->` anchors ──► chunker (page + heading provenance)
```

## Providers

- `tesseract` (default): tesseract.js runs in-process; language data is
  downloaded once into `<localModelCacheDir>/tesseract` (default
  `~/.dsh/cache/dsh-knowledge/local-models/tesseract`). No system packages.
- `external`: POST `{ image: base64, language }` to `ocrEndpoint`; the response
  must be `{ "text": "..." }`. Use this for a GPU OCR service.
- `ovis`: the tuned **OvisOCR3** pipeline (`ovisocr3_pipeline worker`,
  newline-delimited JSON). It converts the whole PDF in one request, uses the
  native text layer where a page has one, and OCRs the rest; results keep page
  numbers and review flags. v2 auto-discovers the managed install created by
  the v1 plugin (`<DSH_HOME>/storages/knowledge-markdown-v1/ocr/ocr3`:
  release venv + package + verified model). Override with `ovisPython`,
  `ovisPackageDir`, `ovisModelDir`; first document pays ~40 s of model startup,
  later documents reuse the warm worker.
- `none`: pages without a text layer stay empty.

## Throughput (measured here, RTX PRO 5000 Blackwell)

| Path | Cold | Warm |
|---|---|---|
| OvisOCR3, 1-page scanned PDF | 34.6 s (33–37 s is model load) | — |
| OvisOCR3, 10-page scanned PDF | 35.4 s total | **0.93 s for 10 pages ≈ 10.8 pages/s** |
| tesseract, 1 page at 200 dpi | 0.6–0.9 s | 0.5–0.8 s |

"One page per second" is stale for the warm Ovis path on this hardware; heavy
layout pages with figures/tables are slower than plain text pages.

## GPU fallback

When `ocrProvider` is `ovis`, a failed document falls back per document:

- Before each PDF, the reader checks free NVIDIA memory with `nvidia-smi`.
  Below `ovisMinFreeMiB` (default 1024) the document goes straight to the
  fallback.
- A worker crash, CUDA OOM or a startup timeout (default
  `ovisStartupTimeoutSeconds: 180`) marks Ovis unavailable for
  `ocrFallbackCooldownSeconds` (default 300), then it is retried.
- `ocrFallback` selects the fallback engine: `tesseract` (CPU, default),
  `external` (any OpenAI-style/HTTP OCR endpoint), or `none` (fail the doc).
- A "GPU busy" document takes the CPU path in ~0.6 s per page in the lab; the
  Ovis warm path is ~10x faster, so the fallback is a stopgap, not a
  replacement.

**Intel iGPU:** the Ovis pipeline runs on CUDA through vLLM and has no iGPU
backend. A native iGPU path would need the v1 OpenVINO/PaddleOCR runtime,
which v2 does not port. The practical iGPU option today is an external OCR
service on the iGPU host selected as `ocrFallback: external`.

Language codes follow tesseract (`eng`, `deu`, `chi_sim`, …). Multiple
languages can be combined with `+` (`eng+deu`).

## Notes

- Rasterizing at 200 dpi is intentional: lower loses small type, higher
  inflates memory without improving recognition much.
- OCR failures are reported per page in the document warnings; the rest of the
  document still indexes.
- Office formats are converted with mammoth/turndown (docx, html) and
  jszip XML walks (pptx, xlsx, epub) — no OCR involved.
- Legacy `.doc` extraction is best-effort; convert to `.docx` or PDF.
