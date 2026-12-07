# Knowledge base v2

A document knowledge base inside DeepSeek Harness: point it at files, folders
or a SharePoint drive, and search the result from the panel or from the
agent's `knowledge_search` tool.

**Highlights**

- PDF → Markdown OCR pipeline (scanned pages are recognized automatically).
- Hybrid retrieval (BM25 + vector + RRF + optional rerank) with page and line
  provenance.
- Sign-in with a local admin password or a domain account; retrieval checks
  the signed-in user's file-share ACLs or SharePoint permissions.
- Folder and SharePoint sources reconcile added, changed and deleted files.

**Limitations**

- Local ONNX models are not bundled; use an embedding API or Ollama.
- SharePoint permission matching uses Entra object ids, not on-prem AD SIDs.
- Agent tools run with the owner's access, not the browser user's.
