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
