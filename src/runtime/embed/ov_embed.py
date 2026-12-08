"""OpenVINO embedding worker for Qwen3-Embedding.

Reads one JSON request per line: {"id": 1, "texts": ["..."]}
Writes one JSON response per line:
    {"id": 1, "vectors": [[...]], "dims": 1024, "device": "NPU"}

Device selection:
  - "auto" (default): NPU, then Intel iGPU (GPU.0), then CPU.
  - "npu", "igpu", "cpu": force that backend, erroring if unavailable.
The discrete GPU (GPU.1 / NVIDIA) is always rejected: embeddings never run
there.

The NPU plugin only accepts static shapes, so the model is reshaped to
1 x 512 tokens for NPU and texts are embedded one at a time. The iGPU and
CPU paths keep dynamic batching.

This worker talks to OpenVINO directly; it does not import PyTorch or
optimum. The managed environment needs openvino, transformers and numpy.
"""
import json
import sys

import numpy as np
import openvino as ov
from transformers import AutoTokenizer

MODEL_DIR = sys.argv[1]
REQUESTED = (sys.argv[2] if len(sys.argv) > 2 else 'auto').strip().lower()

MAX_LENGTH = 512


def is_discrete(name: str) -> bool:
    return 'NVIDIA' in name.upper()


def full_name(core: ov.Core, device: str) -> str:
    try:
        return str(core.get_property(device, 'FULL_DEVICE_NAME'))
    except Exception:
        return device


def choose_device(core: ov.Core, requested: str) -> str:
    devices = list(core.available_devices)
    if requested in ('npu', 'igpu', 'cpu'):
        wanted = {'npu': 'NPU', 'igpu': 'GPU.0', 'cpu': 'CPU'}[requested]
        if wanted not in devices:
            raise SystemExit(f'{requested} requested but {wanted} is not available; devices={devices}')
        if wanted == 'GPU.0' and is_discrete(full_name(core, wanted)):
            raise SystemExit('GPU.0 reported a discrete GPU; refusing to use it')
        return wanted
    if requested == 'GPU.1':
        raise SystemExit('GPU.1 is the discrete GPU; embeddings never run there')
    order = ['NPU', 'GPU.0', 'CPU']
    for device in order:
        if device not in devices:
            continue
        if device == 'GPU.0' and is_discrete(full_name(core, device)):
            continue
        return device
    raise SystemExit(f'no embedding device available; devices={devices}')


core = ov.Core()
DEVICE = choose_device(core, REQUESTED)
tokenizer = AutoTokenizer.from_pretrained(MODEL_DIR)
model = core.read_model(MODEL_DIR + '/openvino_model.xml')
if DEVICE == 'NPU':
    # The NPU plugin rejects dynamic shapes. Pin the graph to one 512-token row;
    # each text is embedded separately below.
    model.reshape({'input_ids': [1, MAX_LENGTH], 'attention_mask': [1, MAX_LENGTH]})
compiled = core.compile_model(model, DEVICE)
inputs = {port.get_any_name(): port for port in compiled.inputs}
output = compiled.output(0)


def normalize(rows: np.ndarray) -> np.ndarray:
    return (rows / np.linalg.norm(rows, axis=1, keepdims=True)).astype('float32')


def hidden_for(text: str) -> np.ndarray:
    encoded = tokenizer(
        [text],
        padding='max_length' if DEVICE == 'NPU' else True,
        truncation=True,
        max_length=MAX_LENGTH,
        return_tensors='np',
    )
    feeds = {inputs[name]: encoded[name] for name in inputs}
    hidden = compiled(feeds)[output]
    mask = encoded['attention_mask']
    last = mask.sum(axis=1) - 1
    return hidden[np.arange(hidden.shape[0]), last]


def embed(texts):
    items = [str(text) for text in texts]
    if DEVICE == 'NPU':
        rows = np.concatenate([hidden_for(text) for text in items], axis=0) if items else np.zeros((0, 1024), dtype='float32')
        return normalize(rows)
    encoded = tokenizer(
        items,
        padding=True,
        truncation=True,
        max_length=MAX_LENGTH,
        return_tensors='np',
    )
    feeds = {inputs[name]: encoded[name] for name in inputs}
    hidden = compiled(feeds)[output]
    mask = encoded['attention_mask']
    last = mask.sum(axis=1) - 1
    rows = hidden[np.arange(hidden.shape[0]), last]
    return normalize(rows)


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        request = json.loads(line)
        vectors = embed(request.get('texts') or [])
        sys.stdout.write(json.dumps({
            'id': request.get('id'),
            'vectors': vectors.tolist(),
            'dims': int(vectors.shape[1]),
            'device': DEVICE,
        }) + '\n')
        sys.stdout.flush()
    except Exception as error:  # keep the worker alive for the next request
        sys.stdout.write(json.dumps({'id': request.get('id'), 'error': str(error)}) + '\n')
        sys.stdout.flush()
