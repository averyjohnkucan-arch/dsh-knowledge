import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { link, lstat, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAsset, verified, withDownloadLock } from '../runtime/assets.js';
import pin from '../runtime/ocr3/release.json' with { type: 'json' };

export const ocr3Mode = 'ovis3-bf16';
export const ocr3Pin = pin;
const bootstrapDir = fileURLToPath(new URL('../runtime/ocr3/', import.meta.url));
const releaseBase = () => 'https://github.com/' + pin.repository + '/releases/download/' + pin.release.tag + '/';

// The plugin pins both the source commit and the bytes of the runnable release.
export function verifyOcr3Pin(entry = pin) {
  const asset = file => Number.isSafeInteger(file?.bytes) && file.bytes > 0 && /^[0-9a-f]{64}$/.test(file.sha256);
  const rel = entry.release;
  const immutable = file => asset(file) && typeof file.url === 'string' &&
    file.url.startsWith('https://raw.githubusercontent.com/' + entry.repository + '/' + rel.commit + '/');
  if (entry.repository !== 'averyjohnkucan-arch/ovis-ocr3-pipeline' || !rel ||
      !/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-.][0-9A-Za-z.-]+)?$/.test(rel.tag) ||
      !/^[0-9a-f]{40}$/.test(rel.commit) || !rel.profile || !asset(rel.worker) || !immutable(rel.manifest) ||
      !/^ovisocr3_pipeline-[\w.+-]+-py3-none-any\.whl$/.test(rel.worker.name) ||
      (rel.runtimeLock && !immutable(rel.runtimeLock)) ||
      ![rel.hardware?.compute, rel.hardware?.memoryMiB, rel.hardware?.driver].every(v => Number.isFinite(v) && v > 0))
    throw new Error('A verified owner release, model manifest, hardware profile and worker wheel are required for OCR3.');
}


export function ocr3Paths(root) {
  const managed = join(root, 'ocr3');
  const model = join(managed, 'models', pin.revision);
  if (!pin.release) return { managed, model };
  const release = join(managed, 'releases', pin.release.worker.sha256);
  return { managed, model, release, worker: join(release, 'package'),
    receipt: join(release, 'qualified.json'), installed: join(release, 'runtime.json') };
}

function fileIdentity(path) {
  const file = statSync(path, { bigint: true });
  if (!file.isFile()) throw new Error('Missing OCR3 runtime file');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

function coreIdentity(paths, python) {
  return [fileIdentity(python), fileIdentity(join(paths.worker, 'ovisocr3_pipeline', 'cli.py')),
    fileIdentity(join(paths.model, 'model.safetensors'))];
}

function runtimeIdentity(paths, python) {
  const pkg = join(paths.worker, 'ovisocr3_pipeline');
  const manifest = JSON.parse(readFileSync(join(pkg, 'model-assets.json')));
  return [...coreIdentity(paths, python),
    ...readdirSync(pkg).filter(name => /\.(py|json|txt)$/.test(name)).sort().map(name => fileIdentity(join(pkg, name))),
    ...manifest.support.files.map(file => fileIdentity(join(paths.model, file.path)))];
}

export function ocr3Runtime(root, qualified = true, full = false) {
  if (!pin.release) return;
  const paths = ocr3Paths(root);
  try {
    const memo = JSON.parse(readFileSync(qualified ? paths.receipt : paths.installed));
    if (process.env.DSH_KNOWLEDGE_OCR3_PYTHON && resolve(process.env.DSH_KNOWLEDGE_OCR3_PYTHON) !== memo.python) return;
    if (memo.worker !== pin.release.worker.sha256 || memo.revision !== pin.revision ||
        memo.profile !== pin.release.profile || !isAbsolute(memo.python)) return;
    // Frequent UI and fingerprint requests stat only the interpreter, worker and weights.
    // Activation and each new worker also check every pinned model and Python support file.
    const files = full ? runtimeIdentity(paths, memo.python) : coreIdentity(paths, memo.python);
    if (!files.every((id, index) => memo.files[index] === id) || (full && files.length !== memo.files.length)) return;
    return { paths, python: memo.python };
  } catch { return undefined; }
}

async function writeReceipt(path, value) {
  const partial = path + '.' + randomUUID();
  try {
    await writeFile(partial, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(partial, path);
  } finally { await rm(partial, { force: true }); }
}

export async function qualifyOcr3(root) {
  const runtime = ocr3Runtime(root, false, true);
  if (!runtime) throw new Error('The OCR3 runtime changed before qualification finished.');
  await writeReceipt(runtime.paths.receipt, JSON.parse(await readFile(runtime.paths.installed, 'utf8')));
}

function workerEnv(worker) {
  return { ...process.env, PYTHONPATH: worker, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1' };
}

export function ocr3Command(root, qualified = true) {
  const runtime = ocr3Runtime(root, qualified, true);
  if (!runtime) throw new Error('The pinned OvisOCR3 pipeline is still being set up.');
  return { command: runtime.python, args: ['-m', 'ovisocr3_pipeline', 'worker', '--model-dir', runtime.paths.model],
    env: workerEnv(runtime.paths.worker), cwd: runtime.paths.worker };
}

// Link individual matching files. The fork writes its lock and receipt in the
// managed destination, so even a read-only canonical model directory is usable.
export async function linkOcr3Cache(model, manifest, candidates, signal) {
  const files = [manifest.weight, ...manifest.support.files];
  for (const row of files) {
    signal.throwIfAborted();
    if (isAbsolute(row.path) || row.path.split(/[\\/]/).some(part => !part || part === '..' || part === '.'))
      throw new Error('Invalid file path in the OCR3 manifest');
    const target = join(model, row.path);
    try { await lstat(target); continue; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const candidate of candidates) {
      const src = resolve(candidate, row.path);
      if (src === target || !(await verified(src, row, signal))) continue;
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      try { await symlink(src, target); }
      catch (error) {
        if (error.code === 'EEXIST') break;
        if (!['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) throw error;
        try { await link(src, target); }
        catch (failure) {
          if (failure.code === 'EXDEV') continue;
          if (failure.code !== 'EEXIST') throw failure;
        }
      }
      break;
    }
  }
}

function caches() {
  const hub = process.env.HF_HUB_CACHE || join(process.env.HF_HOME || join(homedir(), '.cache', 'huggingface'), 'hub');
  return [...new Set([process.env.DSH_KNOWLEDGE_OCR3_MODEL_DIR, process.env.OVIS_OCR3_MODEL_DIR,
    join(homedir(), '.cache', 'ovisocr3', pin.revision),
    join(hub, 'models--ATH-MaaS--OvisOCR3', 'snapshots', pin.revision)].filter(Boolean))];
}

export function validateOcr3Manifest(manifest) {
  if (manifest.repo !== pin.repository || manifest.tag !== pin.release?.tag || manifest.source !== pin.model ||
      manifest.revision !== pin.revision || manifest.weight?.path !== 'model.safetensors' ||
      manifest.weight.sha256 !== pin.weightSha256 || manifest.weight.bytes !== pin.weightBytes ||
      !Array.isArray(manifest.support?.files)) throw new Error('The OCR3 worker and model pins differ.');
}

export async function installOcr3(root, bootstrapPython, run, report, signal) {
  verifyOcr3Pin();
  const paths = ocr3Paths(root);
  await mkdir(paths.release, { recursive: true, mode: 0o700 });
  return withDownloadLock(join(paths.managed, 'setup.sqlite'), signal, async () => {
    if (ocr3Runtime(root, true, true)) return ocr3Mode;
    const { worker, manifest } = pin.release;
    const downloads = join(paths.managed, 'downloads');
    const wheelPath = join(downloads, basename(worker.name));
    const manifestPath = join(paths.release, 'model-assets.json');
    report('Downloading the pinned OvisOCR3 worker and model manifest');
    await downloadAsset(releaseBase() + encodeURIComponent(worker.name), wheelPath, worker, () => {}, signal);
    await downloadAsset(manifest.url, manifestPath, manifest, () => {}, signal);
    const modelManifest = JSON.parse(await readFile(manifestPath));
    validateOcr3Manifest(modelManifest);
    const { python, uv } = await bootstrapPython();
    const common = { ...process.env, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', UV_NO_MODIFY_PATH: '1' };
    // Use a private import directory even when a pre-existing inference interpreter is supplied.
    await run(uv, ['--no-config', 'pip', 'install', '--no-deps', '--no-index', '--reinstall', '--python', python,
      '--target', paths.worker, wheelPath], common, signal, report);
    if (!(await verified(join(paths.worker, 'ovisocr3_pipeline', 'model-assets.json'), manifest, signal)))
      throw new Error('The worker wheel contains a different OCR3 asset manifest.');
    await linkOcr3Cache(paths.model, modelManifest, caches(), signal);
    const modelInstall = { weightPayloads: 0, supportPayloads: 0, reusedWeight: false };
    const observe = line => {
      if (line.startsWith('Received payload bytes for ')) {
        const name = line.slice('Received payload bytes for '.length);
        if (modelManifest.weight.parts.some(part => part.name === name)) modelInstall.weightPayloads++;
        if (name === modelManifest.support.name) modelInstall.supportPayloads++;
      }
      if (line.startsWith('Verified existing model.safetensors')) modelInstall.reusedWeight = true;
      report(line);
    };
    await run(python, ['-m', 'ovisocr3_pipeline', 'install', '--model-dir', paths.model],
      workerEnv(paths.worker), signal, observe, bootstrapDir);
    const override = process.env.DSH_KNOWLEDGE_OCR3_PYTHON;
    const interpreter = override ? resolve(override) : join(paths.release, 'venv/bin/python');
    if (!override) {
      if (!(await stat(interpreter).catch(() => undefined))?.isFile())
        await run(uv, ['--no-config', 'venv', '--python', python, join(paths.release, 'venv')], common, signal, report);
      report('Installing the pinned OvisOCR3 inference runtime');
      const args = ['--no-config', 'pip', 'install', '--python', interpreter, '--index-url', 'https://pypi.org/simple'];
      if (pin.release.runtimeLock) {
        const lock = pin.release.runtimeLock;
        const requirements = join(paths.release, 'requirements.txt');
        await downloadAsset(lock.url, requirements, lock, () => {}, signal);
        if (lock.requireHashes) args.push('--require-hashes');
        args.push('--requirement', requirements);
      } else {
        args.push(wheelPath + '[inference]');
      }
      await run(uv, args, common, signal, report);
    }
    await run(interpreter, ['-m', 'ovisocr3_pipeline', 'doctor', '--model-dir', paths.model],
      workerEnv(paths.worker), signal, report, bootstrapDir);
    await writeReceipt(paths.installed, { python: interpreter, worker: worker.sha256, revision: pin.revision,
      profile: pin.release.profile, modelInstall, files: runtimeIdentity(paths, interpreter) });
    return ocr3Mode;
  });
}

export function ocr3Result(reply) {
  if (reply.backend !== ocr3Mode || reply.source?.revision !== pin.revision ||
      reply.profile !== pin.release?.profile || !Array.isArray(reply.page_results) ||
      !Array.isArray(reply.review_pages) || typeof reply.markdown !== 'string')
    throw new Error('The OCR3 worker returned an unexpected backend, revision or pipeline profile.');
  let offset = 0;
  const page_spans = [];
  for (const [i, row] of reply.page_results.entries()) {
    if (row.page !== i + 1 || typeof row.text !== 'string' ||
        reply.markdown.slice(offset, offset + row.text.length) !== row.text)
      throw new Error('The OCR3 worker returned inconsistent Markdown page offsets.');
    page_spans.push({ page: row.page, start: offset, end: offset + row.text.length });
    offset += row.text.length + 2;
  }
  if (!page_spans.length || reply.pages !== page_spans.length || offset - 2 !== reply.markdown.length)
    throw new Error('The OCR3 worker returned incomplete page boundaries.');
  return { ...reply, page_spans, review_pages: Object.fromEntries(reply.review_pages.map(page => [page, ['OCR review required']])),
    processorVersion: 'OvisOCR3 ' + pin.release.tag + ' ' + reply.profile + ' @ ' + pin.revision };
}
