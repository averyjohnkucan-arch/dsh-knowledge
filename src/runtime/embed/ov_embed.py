"""OpenVINO embedding worker for Qwen3-Embedding (iGPU only).

Reads one JSON request per line: {"id": 1, "texts": ["..."]}
Writes one JSON response per line: {"id": 1, "vectors": [[...]], "dims": 1024}

The model is compiled once and kept hot. Device is fixed to GPU.0 (Intel
iGPU); GPU.1 (the discrete GPU) is rejected so embeddings never consume it.
"""
import json
import sys
import numpy as np
import openvino as ov
from transformers import AutoTokenizer
from optimum.intel import OVModelForFeatureExtraction

MODEL_DIR = sys.argv[1]
DEVICE = sys.argv[2] if len(sys.argv) > 2 else 'GPU.0'

core = ov.Core()
if DEVICE not in core.available_devices:
    raise SystemExit(f'{DEVICE} not available; devices={core.available_devices}')
if DEVICE == 'GPU.1' or 'NVIDIA' in core.get_property(DEVICE, 'FULL_DEVICE_NAME'):
    raise SystemExit('refusing to run embeddings on the discrete GPU')

tokenizer = AutoTokenizer.from_pretrained(MODEL_DIR)
model = OVModelForFeatureExtraction.from_pretrained(MODEL_DIR, device=DEVICE, compile=True)


def embed(texts):
    batch = tokenizer(texts, padding=True, truncation=True, max_length=512, return_tensors='pt')
    out = model(**batch)
    hidden = out.last_hidden_state
    mask = batch['attention_mask']
    # Qwen3 uses last-token pooling: the final non-padding token.
    last = mask.sum(dim=1) - 1
    rows = hidden[range(hidden.shape[0]), last]
    rows = rows / rows.norm(dim=1, keepdim=True)
    return rows.detach().cpu().numpy().astype('float32')


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        request = json.loads(line)
        vectors = embed(request.get('texts') or [])
        sys.stdout.write(json.dumps({'id': request.get('id'), 'vectors': vectors.tolist(), 'dims': int(vectors.shape[1])}) + '\n')
        sys.stdout.flush()
    except Exception as error:  # keep the worker alive for the next request
        sys.stdout.write(json.dumps({'id': request.get('id'), 'error': str(error)}) + '\n')
        sys.stdout.flush()
