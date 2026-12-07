# Hardware-aware scheduler — findings and design

Status: **design + device probe only** (no runtime device selection shipped yet).

## This machine

| Device | Present | Usable by current stack |
|---|---|---|
| NVIDIA RTX PRO 5000 (24 GB) | yes | OvisOCR3 (vLLM/CUDA). Embeddings/rerank currently bypass it (CPU only). |
| Intel Arrow Lake iGPU | yes | No OpenVINO/oneAPI runtime installed; not plumbed into onnxruntime-node. |
| Intel Arrow Lake NPU (`/dev/accel0`) | yes | No OpenVINO runtime; onnxruntime-node has no NPU execution provider. |
| CPU | yes | Qwen3-Embedding-0.6B + bge-reranker-base via onnxruntime-node. |

`python3 -c "import openvino"` fails; OpenVINO is not installed. onnxruntime-node exposes only CPU execution in this build.

## Intended policy

1. **OCR (OvisOCR3)** — prefer the dGPU, but yield it:
   - before a request, read `nvidia-smi --query-gpu=memory.total,memory.used --format=csv` and a configurable reserve;
   - if free memory is below the reserve or another process owns the GPU, do not start Ovis; OCR the page with the CPU fallback (tesseract) or an external endpoint;
   - when the foreign process ends, the next OCR request may use the GPU again.
   - This is the existing "GPU busy fallback" idea from the v2 build, adapted to the managed Ovis worker.
2. **Embeddings / retrieval** — NPU first (keep Qwen3-Embedding hot on the NPU), then iGPU, then CPU; never the dGPU.
3. **Reranking** — CPU by default (measured ~0.4–0.7 s for 12 candidates); NPU if OpenVINO conversion proves faster; never dGPU.

## What must be built

- Install OpenVINO runtime + `optimum-intel` conversion of `Qwen3-Embedding-0.6B` and `bge-reranker-base` to OpenVINO IR (or use ONNX + OpenVINO EP if supported).
- Add a device abstraction in `src/knowledge/embed.ts` / `local-rerank.ts`: `auto | npu | igpu | cpu | cuda`, with capability probing and fallback.
- Ovis worker: GPU admission check (`nvidia-smi`) + preemption signal; fallback to CPU OCR for the current document.
- Metrics: record chosen device and time per OCR page / embedding batch so the admin dashboard can show device utilization.

## Why it is not shipped yet

NPU/iGPU inference requires a runtime and model conversion that are not present, and a wrong execution provider silently falls back to CPU. Shipping device flags without the runtime would claim capability the host does not have. The remaining work is a scoped port, not a config toggle.
