import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import models from './weights.json' with { type: 'json' };

export { models };
export const vectorFormat = 'qwen3-0.6b/' + models.embedding.revision + '/fp16-last-token-l2-v1';

async function fileSize(path) {
  try { return (await stat(path)).size; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

export async function verified(path, asset, signal) {
  if (await fileSize(path) !== asset.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex') === asset.sha256;
}

// A SQLite transaction gives two Harness processes an OS-owned lock that is also
// released on a crash. No model data or credentials are stored in the lock database.
async function lockDownload(path, signal) {
  const lock = new DatabaseSync(path);
  try {
    for (;;) {
      signal.throwIfAborted();
      try { lock.exec('BEGIN IMMEDIATE'); return lock; }
      catch (error) {
        if (error.errcode !== 5 && error.errcode !== 6) throw error;
        await delay(250, undefined, { signal });
      }
    }
  } catch (error) {
    lock.close();
    throw error;
  }
}

export async function withDownloadLock(path, signal, operation) {
  const lock = await lockDownload(path, signal);
  try { return await operation(); }
  finally { lock.close(); }
}

async function adoptLegacyPartial(path, partial, bytes) {
  const prefix = basename(path) + '.';
  let best = await fileSize(partial);
  let source;
  for (const name of await readdir(dirname(path))) {
    const suffix = name.slice(prefix.length);
    if (!name.startsWith(prefix) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part$/.test(suffix)) continue;
    const candidate = join(dirname(path), name);
    const size = await fileSize(candidate);
    if (size > best && size <= bytes) { source = candidate; best = size; }
  }
  // A prior plugin version may still own its temporary file during a hot upgrade.
  if (source) await copyFile(source, partial);
}

async function transfer(url, partial, asset, report, signal) {
  let offset = await fileSize(partial);
  if (offset >= asset.bytes) {
    if (offset === asset.bytes && await verified(partial, asset, signal)) return;
    await rm(partial, { force: true });
    offset = 0;
  }
  const headers = { 'accept-encoding': 'identity' };
  if (offset) headers.Range = 'bytes=' + offset + '-';
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(45 * 60_000)]);
  const response = await fetch(url, { headers, signal: timeout });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 416) await rm(partial, { force: true });
    const error = new Error('Download failed for ' + asset.path + ' (HTTP ' + response.status + ')');
    error.permanent = response.status >= 400 && response.status < 500 && ![408, 416, 429].includes(response.status);
    throw error;
  }
  if (response.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (!range || Number(range[1]) !== offset || Number(range[2]) < offset ||
        Number(range[2]) >= asset.bytes || Number(range[3]) !== asset.bytes) {
      await response.body.cancel();
      throw new Error('Unexpected download range for ' + asset.path);
    }
  } else if (response.status === 200) {
    // Some distributors ignore Range. Reuse the response as a clean full transfer.
    offset = 0;
  } else {
    await response.body.cancel();
    throw new Error('Unexpected download status ' + response.status);
  }
  let size = offset;
  let nextReport = 0;
  report(size);
  const meter = new Transform({
    transform(chunk, encoding, done) {
      size += chunk.length;
      if (size > asset.bytes) return done(new Error('Download exceeds expected size: ' + asset.path));
      if (Date.now() >= nextReport) { report(size); nextReport = Date.now() + 250; }
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(partial, { flags: offset ? 'a' : 'w' }), { signal: timeout });
  if (size !== asset.bytes) throw new Error('Incomplete download for ' + asset.path);
  if (!(await verified(partial, asset, signal))) {
    await rm(partial, { force: true });
    throw new Error('Checksum mismatch for ' + asset.path);
  }
}

export async function downloadAsset(url, path, asset, report, signal) {
  await mkdir(dirname(path), { recursive: true });
  return withDownloadLock(path + '.download.sqlite', signal, async () => {
    if (await verified(path, asset, signal)) return;
    const partial = path + '.part';
    await adoptLegacyPartial(path, partial, asset.bytes);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        await transfer(url, partial, asset, report, signal);
        await rename(partial, path);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (error.permanent || attempt >= 4) throw error;
        await delay(500 * 2 ** attempt, undefined, { signal });
      }
    }
  });
}

// A file becomes visible to inference only after its pinned length and SHA-256 match.
export async function installModel(root, kind, report, signal) {
  const manifest = models[kind];
  const total = manifest.files.reduce((sum, item) => sum + item.bytes, 0);
  let complete = 0;
  for (const asset of manifest.files) {
    const path = join(root, kind, asset.path);
    const url = 'https://huggingface.co/' + manifest.repo + '/resolve/' + manifest.revision + '/' + asset.path;
    const progress = bytes => report({ file: asset.path, received: complete + bytes, total });
    progress(0);
    await downloadAsset(url, path, asset, progress, signal);
    complete += asset.bytes;
    report({ file: asset.path, received: complete, total });
  }
}
