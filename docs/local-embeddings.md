# Local embeddings: NPU, iGPU, CPU

The knowledge plugin embeds with Qwen3-Embedding-0.6B through OpenVINO. One
worker serves every device; `localEmbeddingDevice` controls selection.

| Value | Behaviour |
|---|---|
| `auto` (default) | Single-text calls (search queries) use the NPU; batches use the Intel iGPU. Falls back NPU → iGPU → CPU. |
| `npu` | Require NPU; error if unavailable. |
| `igpu` | Require Intel iGPU; error if unavailable. |
| `cpu` | Use the pure-Node ONNX path, no Python runtime. |

The discrete GPU (`GPU.1`, NVIDIA) is rejected in every mode. The worker exits
rather than embedding on it.

## Bundled components

`scripts/npu-driver/debs/` ships the pinned Intel NPU userspace packages
(`intel-driver-compiler-npu`, `intel-level-zero-npu`, `intel-fw-npu` 1.39.1,
Ubuntu 26.04). `scripts/npu-driver/install.sh` installs them with dpkg and
finishes dependencies with apt; root is required, and the plugin never installs
a kernel-adjacent driver on its own.

`scripts/setup-local-embeddings.sh` creates the managed runtime and model:

```
<DSH_HOME>/storages/knowledge-igpu/venv/bin/python
<DSH_HOME>/storages/knowledge-igpu/model/openvino_model.xml
```

Pass `--npu-driver` to install the driver in the same run. Without the model
the script exports it with `optimum-cli` (about 1.2 GB of downloads); you can
also copy an existing OpenVINO IR directory with `openvino_model.xml`,
`openvino_model.bin` and the tokenizer files and point `ovModelDir` at it.

The plugin auto-discovers the managed paths. If the model is missing while an
accelerated device is requested, the service logs a warning and keeps the CPU
`embed-process` path instead of failing requests.

## Worker protocol

`src/runtime/embed/ov_embed.py` reads JSON lines
`{"id":1,"texts":["..."]}` and answers
`{"id":1,"vectors":[[...]],"dims":1024,"device":"NPU"}`. The NPU plugin only
compiles static shapes, so the model is reshaped to one 512-token row and texts
are embedded one at a time. iGPU and CPU keep dynamic batches.

Measured on the development host: NPU 0.156 s/text (512-token rows, ~37 s first
compile), Intel iGPU 0.122 s/text for 8-text batches, CPU 0.28 s/text. Bulk
indexing therefore runs on the iGPU; single query embeddings run on the NPU,
which keeps retrieval independent of OCR/GPU load. Forcing `npu` for bulk work
works but is slower; `auto` is the intended setting.

## Checking the active device

`GET /knowledge/embeddings/status` returns the configured mode, model directory,
the requested device and the device used by the last embedding batch:

```
{"configured":"auto","modelDir":"/home/user/.dsh/storages/knowledge-igpu/model","device":"auto","lastDevice":"NPU"}
```

`auto` routes a single query text to the NPU and document batches to the Intel
iGPU. The service logs each device change as `[kb-embed] worker device NPU`
(or `GPU.0`). Query embeddings use the same OpenVINO worker, so a search does
not start a second ONNX process.

## Query routing

`embedQueryTexts` checks the OpenVINO override before starting the ONNX query
worker. With a local provider and an OpenVINO backend configured, search queries
therefore run on the NPU (one text, static 1x512 graph) instead of the CPU
query worker.
