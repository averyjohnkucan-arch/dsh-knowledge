"""OpenVINO embedding worker for Qwen3-Embedding.

Reads one JSON request per line: {"id": 1, "texts": ["..."]}
Writes one JSON response per line:
    {"id": 1, "vectors": [[...]], "dims": 1024, "device": "NPU"}

Device selection:
  - "auto" (default): interactive single-text requests (search queries) use the
    NPU; batches (document indexing) use the Intel iGPU. Each falls back to the
    next available backend: NPU, Intel iGPU (GPU.0), CPU.
  - "npu", "igpu", "cpu": force that backend.
The discrete GPU (GPU.1 / NVIDIA) is always rejected: embeddings never run
there.

The NPU plugin only compiles static shapes, so its graph is reshaped to one
512-token row. The iGPU and CPU graphs keep dynamic batching.

This worker talks to OpenVINO directly; it does not import PyTorch or optimum.
The runtime needs openvino, transformers and numpy.
"""
import json
import sys

import numpy as np
import openvino as ov
from transformers import AutoTokenizer

MODEL_DIR = sys.argv[1]
REQUESTED = (sys.argv[2] if len(sys.argv) > 2 else 'auto').strip().lower()
MAX_LENGTH = 512

core = ov.Core()
tokenizer = AutoTokenizer.from_pretrained(MODEL_DIR)


def full_name(device: str) -> str:
    try:
        return str(core.get_property(device, 'FULL_DEVICE_NAME'))
    except Exception:
        return device


def usable(device: str) -> bool:
    if device not in core.available_devices:
        return False
    return not (device == 'GPU.0' and 'NVIDIA' in full_name(device).upper())


class Backend:
    def __init__(self, device: str):
        self.device = device
        model = core.read_model(MODEL_DIR + '/openvino_model.xml')
        if device == 'NPU':
            model.reshape({'input_ids': [1, MAX_LENGTH], 'attention_mask': [1, MAX_LENGTH]})
        self.compiled = core.compile_model(model, device)
        self.inputs = {port.get_any_name(): port for port in self.compiled.inputs}
        self.output = self.compiled.output(0)

    def embed(self, texts):
        items = [str(text) for text in texts]
        if not items:
            return np.zeros((0, 1024), dtype='float32')
        if self.device == 'NPU':
            rows = np.concatenate([self._one(text) for text in items], axis=0)
            return normalize(rows)
        encoded = tokenizer(items, padding=True, truncation=True, max_length=MAX_LENGTH, return_tensors='np')
        feeds = {self.inputs[name]: encoded[name] for name in self.inputs}
        hidden = self.compiled(feeds)[self.output]
        last = encoded['attention_mask'].sum(axis=1) - 1
        return normalize(hidden[np.arange(hidden.shape[0]), last])

    def _one(self, text):
        encoded = tokenizer([text], padding='max_length', truncation=True, max_length=MAX_LENGTH, return_tensors='np')
        feeds = {self.inputs[name]: encoded[name] for name in self.inputs}
        hidden = self.compiled(feeds)[self.output]
        last = encoded['attention_mask'].sum(axis=1) - 1
        return hidden[np.arange(hidden.shape[0]), last]


def normalize(rows: np.ndarray) -> np.ndarray:
    return (rows / np.linalg.norm(rows, axis=1, keepdims=True)).astype('float32')


def compile_named(name: str) -> Backend:
    device = {'npu': 'NPU', 'igpu': 'GPU.0', 'cpu': 'CPU'}[name]
    if not usable(device):
        raise SystemExit(f'{name} requested but {device} is unavailable; devices={core.available_devices}')
    return Backend(device)


def backend_list() -> list:
    order = {'npu': ['npu'], 'igpu': ['igpu'], 'cpu': ['cpu']}
    if REQUESTED in order:
        return order[REQUESTED]
    if REQUESTED == 'gpu.1':
        raise SystemExit('GPU.1 is the discrete GPU; embeddings never run there')
    return ['npu', 'igpu', 'cpu']


backends = {}
errors = {}
for name in backend_list():
    try:
        backends[name] = compile_named(name)
    except SystemExit as error:
        errors[name] = str(error)
    except Exception as error:  # unsupported shape/plugin, keep falling back
        errors[name] = str(error)
if not backends:
    raise SystemExit(f'no embedding backend could be compiled: {errors}')


def pick(count: int) -> tuple:
    if REQUESTED == 'auto':
        preferred = ['npu', 'igpu'] if count <= 1 else ['igpu', 'npu']
        for name in preferred:
            if name in backends:
                return name, backends[name]
    name = next(iter(backends))
    return name, backends[name]


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request = None
    try:
        request = json.loads(line)
        texts = request.get('texts') or []
        name, backend = pick(len(texts))
        vectors = backend.embed(texts)
        sys.stdout.write(json.dumps({
            'id': request.get('id'),
            'vectors': vectors.tolist(),
            'dims': int(vectors.shape[1]),
            'device': backend.device,
        }) + '\n')
        sys.stdout.flush()
    except Exception as error:  # keep the worker alive for the next request
        sys.stdout.write(json.dumps({'id': request.get('id') if request else None, 'error': str(error)}) + '\n')
        sys.stdout.flush()
