import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { installOcr3, ocr3Command, ocr3Mode, ocr3Pin, ocr3Result, ocr3Runtime, qualifyOcr3 } from './ocr3.js';

const exec = promisify(execFile);
const source = fileURLToPath(new URL('../runtime/ocr/', import.meta.url));
const support = join(source, 'runtime-support');
const bootstrap = JSON.parse(readFileSync(join(support, 'bootstrap.json')));
const pythonPath = (root) => join(root, 'python/bin/python3.12');
export const platformSupported = process.platform === 'linux' && process.arch === 'x64';

function legacyBackend(root) {
  try {
    const receipt = JSON.parse(readFileSync(join(root, 'installed.json')));
    const mode = receipt.backend;
    if (!['ovis', 'ovis-bf16'].includes(mode)) return;
    const lock = mode === 'ovis' ? 'requirements-linux-ovis.txt' : 'requirements-linux-cu130.txt';
    const hash = createHash('sha256').update(readFileSync(join(support, lock))).digest('hex');
    if (receipt.package_lock_sha256 !== hash || !existsSync(pythonPath(root)) ||
        !existsSync(join(root, 'environments', hash.slice(0, 20), 'ready.json')) ||
        (mode === 'ovis' && !existsSync(join(root, 'llama/llama-server')))) return;
    const { models } = JSON.parse(readFileSync(join(support, 'models-' + mode + '.json')));
    if (!models.every(model => receipt.models?.some(item => item.repo === model.repo && item.revision === model.revision))) return;
    for (const model of models) for (const file of model.files) {
      if (statSync(join(root, model.directory, file.path)).size !== file.bytes) return;
    }
    return mode;
  } catch { return undefined; }
}

let detectedMode;
export function installedBackend(root) {
  return (!detectedMode || detectedMode === ocr3Mode) && ocr3Runtime(root) ? ocr3Mode : legacyBackend(root);
}

export function ocrRevision(root) {
  const backend = installedBackend(root);
  return backend === ocr3Mode
    ? 'OvisOCR3/' + ocr3Pin.release.worker.sha256 + '/' + ocr3Pin.revision
    : 'ovis-ocr2-v1/' + (backend || 'uninstalled');
}

export function firstVisibleGpu(csv, visibility) {
  const devices = csv.trim().split('\n').map(line => line.trim().split(/,\s*/));
  // vLLM uses the first visible CUDA device with tensor_parallel_size=1.
  if (visibility === undefined) return devices[0];
  const id = visibility.trim().split(',')[0].trim();
  if (!id || id === '-1') return;
  return devices.find(([index, uuid]) => index === id || (id.startsWith('GPU-') && uuid.startsWith(id)));
}

async function chooseBackend() {
  try {
    await exec('cc', ['--version'], { timeout: 3000 });
    const { stdout } = await exec('nvidia-smi', ['--query-gpu=index,uuid,compute_cap,memory.total,driver_version', '--format=csv,noheader,nounits'], { timeout: 3000 });
    const device = firstVisibleGpu(stdout, process.env.CUDA_VISIBLE_DEVICES);
    if (device) {
      const [cap, memory, driver] = device.slice(2).map(parseFloat);
      const support = ocr3Pin.release?.hardware;
      if (support && cap >= support.compute && memory >= support.memoryMiB && driver >= support.driver) return ocr3Mode;
      if (cap >= 8 && memory >= 22_000 && driver >= 580) return 'ovis-bf16';
    }
  } catch { /* The compact runtime also runs on CPU. */ }
  return 'ovis';
}

export async function preferredBackendReady(root) {
  const ready = installedBackend(root);
  if (!ready) return false;
  const preferred = detectedMode = await chooseBackend();
  if (preferred === ocr3Mode) return !!ocr3Runtime(root, true, true);
  const legacy = legacyBackend(root);
  return legacy === preferred || legacy === 'ovis';
}

function terminateGroup(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { return; }
  const timer = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
  }, 5000);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

function run(command, args, env, signal, report = () => {}, cwd = source) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let detail = '';
    const output = createInterface({ input: child.stdout });
    const errors = createInterface({ input: child.stderr });
    output.on('line', (line) => {
      if (/^(Installing |Downloading and verifying |Verified |Received payload bytes for )/.test(line)) report(line.slice(0, 180));
    });
    errors.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      detail = text.slice(-500);
      if (/^(Downloading|Downloaded) [a-z][\w.-]*(?: \([0-9.]+ [KMGT]i?B\))?$/i.test(text)) report(text);
    });
    const cancel = () => terminateGroup(child);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error(detail || 'OCR installer exited with code ' + code));
      else resolve();
    });
  });
}

async function managedPython(root, report, signal) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1',
    PYTHONPATH: '', UV_NO_MODIFY_PATH: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1' };
  await mkdir(root, { recursive: true, mode: 0o700 });
  const prefix = join(root, 'bootstrap-' + bootstrap.uv_version);
  const uv = join(prefix, 'uv');
  if (!existsSync(uv)) {
    report('Downloading the verified Python installer');
    await mkdir(prefix, { recursive: true });
    const res = await fetch(bootstrap.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]) });
    if (!res.ok) throw new Error('Python installer download failed (HTTP ' + res.status + ').');
    const wheel = Buffer.from(await res.arrayBuffer());
    if (wheel.length !== bootstrap.bytes || createHash('sha256').update(wheel).digest('hex') !== bootstrap.sha256)
      throw new Error('Python installer checksum mismatch. Retry setup.');
    const archive = await JSZip.loadAsync(wheel);
    const bin = await archive.file('uv-' + bootstrap.uv_version + '.data/scripts/uv').async('nodebuffer');
    const stage = join(prefix, randomUUID() + '.partial');
    try { await writeFile(stage, bin, { mode: 0o700 }); await rename(stage, uv); }
    finally { await rm(stage, { force: true }); }
  }
  env.DSH_OCR_UV = uv;
  const dir = join(root, 'interpreters');
  report('Installing private Python ' + bootstrap.python_version);
  await run(uv, ['--no-config', 'python', 'install', bootstrap.python_version, '--no-bin', '--install-dir', dir], env, signal);
  const entry = (await readdir(dir, { withFileTypes: true })).find(e => e.isDirectory() && e.name.startsWith('cpython-' + bootstrap.python_version + '-'));
  if (!entry) throw new Error('The managed Python installation is missing.');
  return { python: join(dir, entry.name, 'bin/python3.12'), uv, env };
}

export async function installOcr(root, report, signal) {
  if (!platformSupported) throw new Error('Managed local OCR requires Linux x86-64.');
  const mode = detectedMode = await chooseBackend();
  signal.throwIfAborted();
  if (mode === ocr3Mode) return installOcr3(root, () => managedPython(root, report, signal), run, report, signal);
  const existing = legacyBackend(root);
  if (existing && (existing === mode || existing === 'ovis')) return existing;
  const { python, env } = await managedPython(root, report, signal);
  env.OCR2_RUNTIME = root;
  report('Installing OvisOCR2 (' + (mode === 'ovis-bf16' ? 'CUDA BF16' : 'compact') + ')');
  await rm(join(root, 'verified-probe-v1-' + mode), { force: true });
  await run(python, ['-m', 'document_ocr.install', '--mode', mode], env, signal, report);
  if (legacyBackend(root) !== mode) throw new Error('OCR setup finished with missing assets. Retry setup.');
  return mode;
}

// One request at a time per profile keeps the model hot between imports. A
// canceled active document stops its worker. The next request gets a fresh one.
export class OcrWorker {
  constructor(root) { this.root = root; this.queue = Promise.resolve(); }
  async convert(bytes, suffix, signal, timeout, probeBackend) {
    const folder = await mkdtemp(join(tmpdir(), 'dsh-knowledge-ocr-'));
    try {
      const input = join(folder, 'source.' + suffix);
      await writeFile(input, bytes, { mode: 0o600, signal });
      const task = this.queue.then(async () => {
        signal?.throwIfAborted();
        if (this.closed) throw new Error('Knowledge closed');
        const backend = probeBackend || installedBackend(this.root);
        if (!backend) throw new Error('Local OCR is still being set up. Check Settings → Local Models.');
        if (this.child && this.backend !== backend) this.stop();
        await this.stopping;
        const deadline = AbortSignal.timeout(timeout);
        const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
        return this.request(input, cancellation, backend, !!probeBackend);
      });
      this.queue = task.catch(() => {});
      // Cancel a queued import immediately. Its queue entry checks the same
      // signal before opening the (already removed) temporary input.
      if (!signal) return await task;
      signal.throwIfAborted();
      let cancel;
      const aborted = new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      });
      try { return await Promise.race([task, aborted]); }
      finally { signal.removeEventListener('abort', cancel); }
    } finally { await rm(folder, { recursive: true, force: true }); }
  }
  launch(backend, testing) {
    const entry = backend === ocr3Mode ? ocr3Command(this.root, !testing) : {
      command: pythonPath(this.root), args: ['-m', 'document_ocr', 'worker'], cwd: source,
      env: { ...process.env, OCR2_RUNTIME: this.root, PYTHONPATH: '', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' },
    };
    const child = spawn(entry.command, entry.args, { cwd: entry.cwd, env: entry.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.backend = backend;
    this.child = child;
    this.exit = new Promise(resolve => child.once('close', resolve));
    let tail = '';
    child.stderr.on('data', chunk => { tail = (tail + chunk).slice(-1024); });
    const fail = (reason) => { if (this.child === child) { this.child = undefined; this.pending?.(reason); } };
    child.stdin.on('error', fail);
    child.once('error', fail);
    child.once('close', code => fail(new Error('OCR worker exited (' + code + '). ' + tail.trim().slice(-500))));
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child !== child) return;
      try { this.pending?.(null, JSON.parse(line)); }
      catch { this.pending?.(new Error('Invalid response from local OCR worker')); }
    });
    return child;
  }
  request(input, signal, backend, testing) {
    signal.throwIfAborted();
    clearTimeout(this.idle);
    const child = this.child || this.launch(backend, testing);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => { this.pending?.(signal.reason); this.stop(); };
      this.pending = (error, reply) => {
        this.pending = undefined;
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else if (reply?.id !== id || reply.version !== 1) reject(new Error('Mismatched OCR worker response'));
        else if (reply.status === 'error') reject(new Error(reply.error?.message || 'OCR conversion failed'));
        else {
          try { resolve(backend === ocr3Mode ? ocr3Result(reply) : reply); }
          catch (failure) { reject(failure); }
        }
        this.idle = setTimeout(() => this.stop(), 60_000);
        this.idle.unref();
      };
      signal.addEventListener('abort', cancel, { once: true });
      child.stdin.write(JSON.stringify({ version: 1, id, input }) + '\n', error => { if (error) this.pending?.(error); });
    });
  }
  stop() {
    clearTimeout(this.idle);
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.stopping = this.exit;
    child.stdin.end();
    terminateGroup(child);
  }
  close() { this.closed = true; this.pending?.(new Error('Knowledge closed')); this.stop(); return this.stopping; }
}

export async function verifyOcr(worker, backend, signal) {
  const isOcr3 = backend === ocr3Mode;
  const marker = join(worker.root, 'verified-probe-v1-' + backend);
  if (isOcr3 ? ocr3Runtime(worker.root) : existsSync(marker)) return;
  const image = readFileSync(join(support, 'probe.png'));
  const reply = await worker.convert(image, 'png', signal, 20 * 60_000, backend);
  if (reply.status !== 'complete' || !/4827/.test(reply.markdown))
    throw new Error('The local OCR model failed to read the setup test image. Retry setup.');
  if (isOcr3) await qualifyOcr3(worker.root);
  else await writeFile(marker, '4827\n', { mode: 0o600 });
}
