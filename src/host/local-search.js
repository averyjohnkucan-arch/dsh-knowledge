import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Engine, steps } from './engine.js';
import { ParallelIndex } from './parallel-index.js';
import { OcrWorker, installOcr, installedBackend, platformSupported, preferredBackendReady, ocrRevision, verifyOcr } from './ocr.js';
import { readRegisteredPages } from './ocr-readers.js';
import { models } from '../runtime/assets.js';
import { pdfBody } from './pdf.js';
import { askVision, imageMarkdown } from './vision.js';
export { isDocumentVision, visionCatalog } from './vision.js';

export const embeddingId = 'dsh-local/Qwen3-Embedding-0.6B-Portable-FP16';
export const rerankerId = 'Qwen/Qwen3-Reranker-0.6B';
export const defaults = Object.freeze({
  ocrModel: '',
  descriptionModel: '',
  device: 'auto',
  threads: 0,
  unloadSeconds: 120,
  schedule: 'background',
  quietSeconds: 15,
  windowStart: '22:00',
  windowEnd: '07:00',
});

export function settingsPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Settings must be an object');
  const choices = {
    device: ['auto', 'single', 'cpu', 'gpu', 'igpu', 'npu'],
    schedule: ['always', 'background', 'window', 'paused'],
  };
  const limits = { threads: [0, 64], unloadSeconds: [0, 86400], quietSeconds: [0, 3600] };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, key)) throw new Error('Unknown setting ' + key);
    if (choices[key] && !choices[key].includes(value)) throw new Error('Invalid ' + key);
    if (
      limits[key] &&
      (!Number.isInteger(value) || value < limits[key][0] || value > limits[key][1])
    )
      throw new Error('Invalid ' + key);
    if (
      (key === 'windowStart' || key === 'windowEnd') &&
      (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    )
      throw new Error('Enter a time in HH:MM format');
    if (
      key.endsWith('Model') &&
      (typeof value !== 'string' || value.length > 512 || (value && !/^[^\s/]+\/\S+$/.test(value)))
    )
      throw new Error('Select a registered model');
  }
  return input;
}


// This database holds setup preferences. The original Knowledge service owns every base and document.
const root = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'knowledge-markdown-v1');
export function hasSetup() { return existsSync(join(root(), 'library.sqlite')); }
class Preferences {
  constructor() {
    mkdirSync(root(), { recursive: true });
    this.db = new DatabaseSync(join(root(), 'library.sqlite'));
    this.db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  get(key, fallback) {
    const row = this.db.prepare('SELECT value FROM config WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }
  put(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO config VALUES (?,?)').run(key, JSON.stringify(value));
  }
  settings() {
    return { ...defaults, ...this.get('preferences', {}) };
  }
  configure(patch) {
    this.db
      .prepare(
        "INSERT INTO config(key,value) VALUES('preferences',?) ON CONFLICT(key) DO UPDATE SET value=json_patch(config.value, excluded.value)",
      )
      .run(JSON.stringify(settingsPatch(patch)));
    return this.settings();
  }
}
let current;
let indexDriver;
export function attachIndexDriver(driver) {
  indexDriver = driver;
  if (current) current.parallel.driver = driver;
  return () => {
    if (indexDriver !== driver) return;
    indexDriver = undefined;
    if (current) current.parallel.driver = undefined;
  };
}
function runtime() {
  if (!current) {
    const store = new Preferences();
    const engine = new Engine(join(root(), 'models'), store);
    const parallel = new ParallelIndex(engine, store, indexDriver);
    engine.usesParallel = () => parallel.enabled;
    current = { store, engine, parallel,
      ocr: new OcrWorker(join(root(), 'ocr')), jobs: new Map(), controller: new AbortController() };
  }
  return current;
}
export function setupState() {
  const { engine, store, parallel } = runtime();
  const automatic = store.get('automaticSetup', undefined);
  if (automatic?.status === 'running' && automatic.step === 'ocr' && current.stage) automatic.stage = current.stage;
  return { setup: engine.state, steps, settings: store.settings(), automatic, parallelSupported: !!parallel.driver,
    parallel: parallel.enabled ? parallel.state : undefined };
}
export function usingParallelIndex() {
  return !!current?.parallel.enabled && current.parallel.state.status === 'ready';
}
export function startSetup(onReady, force = false, scope = 'global') {
  const { engine, parallel } = runtime();
  runtime().store.put('searchScope', scope);
  engine.onReady = onReady;
  if (engine.state.status === 'ready' && !force) {
    void parallel.prepare();
    return Promise.resolve(onReady()).then(setupState);
  }
  engine.start(force);
  if (engine.task) void engine.task.then(() => parallel.prepare());
  return Promise.resolve(setupState());
}
export function resumeSetup(onReady) {
  if (hasSetup() && runtime().engine.state.status === 'running' && runtime().store.get('searchScope', 'global') === 'global') void startSetup(onReady);
}
export function canSelectAutomaticDefaults(hasBases) {
  if (!hasSetup()) return !hasBases;
  const { store } = runtime();
  const saved = store.get('automaticSetup', undefined);
  // All 1.4 automatic receipts were created on an unconfigured profile.
  if (saved) return saved.selectDefaults ?? true;
  return !hasBases && !store.get('setup', undefined);
}
export function pauseAutomaticSetup() {
  if (!hasSetup()) return;
  const rt = runtime();
  const saved = rt.store.get('automaticSetup', undefined);
  if (!rt.automaticTask && saved?.status === 'running') {
    rt.store.put('automaticSetup', { ...saved, status: 'paused' });
    if (!rt.engine.task && rt.engine.state.status === 'running' && rt.store.get('searchScope') === 'automatic')
      rt.engine.update({ status: 'new', step: 0, progress: undefined });
  }
}
function searchAssetsPresent(engine) {
  return ['embedding', 'reranker'].every(kind => models[kind].files.every(asset => {
    try { return statSync(join(engine.root, kind, asset.path)).size === asset.bytes; }
    catch { return false; }
  }));
}

// Activation, a base's setup button and a restart can all request the same assets.
// The stored phase is also the recovery record if the host exits mid-download.
export function startAutomaticSetup(policy, onSearchReady, onOcrReady) {
  const rt = runtime();
  if (rt.automaticTask) return;
  const saved = rt.store.get('automaticSetup', undefined);
  // The boolean form was exported in 1.4. It resumes an existing automatic run.
  if (typeof policy === 'boolean') {
    if (!saved && (!policy || rt.store.get('setup', undefined))) return;
    policy = { search: true, ocr: true };
  }
  const search = policy.search;
  const ocr = policy.ocr && platformSupported;
  if (!search && !ocr) { pauseAutomaticSetup(); return; }
  const signal = rt.controller.signal;
  let step = search ? 'search' : 'ocr';
  const selectDefaults = policy.selectDefaults ?? saved?.selectDefaults ?? true;
  const save = (status, extra) => rt.store.put('automaticSetup', { status, step, selectDefaults, ...extra });
  rt.automaticTask = (async () => {
    const searchReady = !search || (rt.engine.state.status === 'ready' && searchAssetsPresent(rt.engine));
    const ocrReady = !ocr || await preferredBackendReady(rt.ocr.root);
    signal.throwIfAborted();
    if (saved?.status === 'ready' && searchReady && ocrReady && (!ocr || saved.backend === installedBackend(rt.ocr.root))) return;
    if (search) {
      save('running');
      await startSetup(onSearchReady, rt.engine.state.status === 'ready' && !searchReady, 'automatic');
      await rt.engine.task;
      signal.throwIfAborted();
      if (rt.engine.state.status !== 'ready') throw new Error(rt.engine.state.error || 'Local search setup failed.');
    }
    let backend;
    if (ocr) {
      step = 'ocr';
      rt.stage = 'Checking the local OCR runtime';
      save('running');
      backend = await prepareOcr(rt);
      signal.throwIfAborted();
      await onOcrReady();
    }
    signal.throwIfAborted();
    save('ready', { backend });
  })().catch(error => {
    if (!signal.aborted) save('error', { error: String(error.message || error).slice(0, 600) });
  }).finally(() => { rt.automaticTask = undefined; });
}

export function documentSetupState(id, configured) {
  const rt = runtime();
  const automatic = rt.store.get('automaticSetup', {});
  const saved = rt.store.get('document:' + id, configured && automatic.backend && automatic.status === 'ready'
    ? {status:'ready', backend:automatic.backend} : {status:'new'});
  const { engine } = rt;
  if (saved.status === 'running') {
    const checkingSearch = rt.stage === 'search';
    return { status: 'running', supported: platformSupported, stage: checkingSearch ? steps[engine.state.step] : rt.stage || 'Preparing local models',
      ...(checkingSearch && engine.state.progress ? { progress: engine.state.progress } : {}) };
  }
  if (saved.status === 'ready') {
    const backend = installedBackend(rt.ocr.root);
    if (!configured || !backend || !searchAssetsPresent(engine))
      return { status: 'new', supported: platformSupported };
    return { ...saved, backend, supported: platformSupported, parallel: rt.parallel.enabled ? rt.parallel.state : undefined };
  }
  return { ...saved, supported: platformSupported, parallel: rt.parallel.enabled ? rt.parallel.state : undefined };
}

// A base's setup button and activation can share an OCR install even when the
// base uses a different embedding service. Never start Qwen just to migrate OCR.
function prepareOcr(rt) {
  if (!rt.ocrTask) {
    const signal = rt.controller.signal;
    const report = message => { rt.stage = message; };
    rt.ocrTask = (async () => {
      const backend = await installOcr(rt.ocr.root, report, signal);
      signal.throwIfAborted();
      report('Testing the local OCR model on a scanned image');
      await verifyOcr(rt.ocr, backend, signal);
      return backend;
    })().finally(() => { rt.ocrTask = undefined; });
  }
  return rt.ocrTask;
}

async function ensureAssets(rt) {
  const signal = rt.controller.signal;
  const engine = rt.engine;
  if (!platformSupported) throw new Error('Managed local OCR requires Linux x86-64.');
  rt.stage = 'search';
  const repair = engine.state.status === 'ready' && !searchAssetsPresent(engine);
  if (!engine.task && (engine.state.status !== 'ready' || repair)) {
    rt.store.put('searchScope', 'base');
    engine.onReady = () => {};
    engine.start(repair);
  }
  await engine.task;
  signal.throwIfAborted();
  if (engine.state.status !== 'ready') throw new Error(engine.state.error || 'Local search setup failed.');
  const backend = await prepareOcr(rt);
  // The base can index on CPU as soon as OCR is ready. Optional device
  // provisioning has its own status and is canceled by service teardown.
  signal.throwIfAborted();
  void rt.parallel.prepare();
  return backend;
}

function documentAssets(rt) {
  return rt.assets ||= ensureAssets(rt).finally(() => { rt.assets = undefined; });
}

export function startDocumentSetup(id, configured, apply) {
  const rt = runtime();
  if (!rt.jobs.has(id) && documentSetupState(id, configured).status !== 'ready') {
    const key = 'document:' + id;
    rt.store.put(key, { status: 'running' });
    const job = documentAssets(rt).then(async backend => {
      rt.controller.signal.throwIfAborted();
      await apply(id);
      rt.store.put(key, { status: 'ready', backend });
    }).catch(error => {
      if (!rt.controller.signal.aborted) rt.store.put(key, { status: 'error', error: String(error.message || error).slice(0, 600) });
    }).finally(() => rt.jobs.delete(id));
    rt.jobs.set(id, job);
  }
  return documentSetupState(id, configured);
}
export function resumeDocumentSetup(apply) {
  if (!hasSetup()) return;
  const rt = runtime();
  for (const { key } of rt.store.db.prepare("SELECT key FROM config WHERE key LIKE 'document:%'").all()) {
    if (rt.store.get(key, {}).status === 'running') startDocumentSetup(key.slice(9), false, apply);
  }
}
export async function readOcr(bytes, suffix, signal, timeout, ctx, name = 'document') {
  const { ocr, store } = runtime();
  const settings = store.settings();
  if (!settings.ocrModel && !settings.descriptionModel) return ocr.convert(bytes, suffix, signal, timeout);
  if (!ctx) throw new Error('The registered reader requires a running Harness model service.');
  const deadline = AbortSignal.timeout(timeout);
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const local = settings.ocrModel ? undefined : await ocr.convert(bytes, suffix, cancel, timeout);
  if (local && (local.status !== 'complete' || local.complete_pages !== local.pages)) return local;
  const ask = (model, role, image, cancellation) => askVision(ctx, model, role, image, cancellation);
  return readRegisteredPages(bytes, suffix, name, settings, ask, local, cancel);
}
export function ocrIdentity() {
  return ocrRevision(join(root(), 'ocr'));
}

export async function configure(ctx, patch) {
  if (patch.ocrModel || patch.descriptionModel) {
    const { visionCatalog } = await import('./vision.js');
    const { models } = await visionCatalog(ctx);
    for (const id of [patch.ocrModel, patch.descriptionModel].filter(Boolean)) {
      if (!models.some(model => model.id === id && model.acceptsImages !== false)) throw new Error('Select a vision model registered in Harness.');
    }
  }
  const { engine, store, parallel } = runtime();
  const before = store.settings();
  const settings = store.configure(patch);
  if (settings.device !== before.device && ['ready','running'].includes(engine.state.status)) {
    if (!engine.task) engine.onReady = () => {};
    engine.start(true);
    if (engine.task) void engine.task.then(() => parallel.prepare(true));
  } else if (patch.device === 'auto') {
    void parallel.prepare(true);
  }
  return setupState();
}
export async function closeSearch() {
  if (!current) return;
  const { engine, store, jobs, ocr, controller, automaticTask } = current;
  current = undefined;
  controller.abort();
  const workerExit = ocr.close();
  engine.close();
  await Promise.allSettled([workerExit, engine.task, automaticTask, ...jobs.values()]);
  store.db.close();
}
export async function enterForeground() {
  const engine = current?.engine;
  if (!engine) return () => {};
  engine.foreground++;
  if (!current.ocr.pending) current.ocr.stop();
  await engine.workers.accelerator.stop('Reserved for chat');
  return () => { engine.foreground--; engine.lastChat = Date.now(); };
}
export async function embedPassages(texts, purpose, signal) {
  const { engine, parallel, controller } = runtime();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  if (engine.state.status !== 'ready') throw new Error('Finish local search setup in Settings → Local Models.');
  const vectors = [];
  for (let i = 0; i < texts.length;) {
    signal.throwIfAborted();
    while (purpose === 'index' && !engine.canIndex()) {
      await delay(500, undefined, { signal });
    }
    if (purpose === 'index' && parallel.enabled) {
      void parallel.prepare();
      if (parallel.state.status === 'ready' && !engine.foreground) {
        const batch = texts.slice(i, i + 32);
        const result = await parallel.embed(batch, signal);
        signal.throwIfAborted();
        if (result) {
          vectors.push(...result);
          i += batch.length;
          continue;
        }
        // Recheck the indexing schedule before retrying an interrupted batch.
        continue;
      }
      vectors.push(await engine.cpu(texts[i++]));
    } else {
      vectors.push(await engine.embed(texts[i++], purpose === 'query'));
    }
  }
  return vectors;
}
export async function rankPassages(query, texts, signal) {
  const { engine } = runtime();
  const scores = [];
  for (const text of texts) {
    signal.throwIfAborted();
    scores.push(await engine.score(query, text));
  }
  return scores;
}

const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
export function markdownTitle(title, text) {
  const body = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!body.trim() || /^#{1,6}\s/.test(body)) return body;
  return '# ' + title.replace(/[\r\n]+/g, ' ').replace(/([\\*_\[\]#<>])/g, '\\$1') + '\n\n' + body;
}
export function visionFingerprint(omitEmpty = false) {
  if (!hasSetup()) return '';
  const { ocrModel, descriptionModel } = runtime().store.settings();
  if (omitEmpty && !ocrModel && !descriptionModel) return '';
  return JSON.stringify([ocrModel, descriptionModel]);
}
export async function readVisual(ctx, bytes, name, kind, signal = new AbortController().signal) {
  const settings = runtime().store.settings();
  if (kind === 'pdf' && !settings.ocrModel && !settings.descriptionModel) return;
  const ask = (model, role, image, cancellation) => askVision(ctx, model, role, image, cancellation);
  const imageType = imageTypes[kind];
  if (imageType) return markdownTitle(name, await imageMarkdown({ bytes, name, mime: imageType }, '', true, settings, ask, signal));
  if (kind === 'pdf') return markdownTitle(name, await pdfBody({ source: bytes }, settings, ask, signal, () => {}));
}
