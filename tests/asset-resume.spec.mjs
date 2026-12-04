import { afterEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { downloadAsset } from '../src/runtime/assets.js';

const cleanups = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()(); });

async function fixture(handle) {
  const root = await mkdtemp(join(tmpdir(), 'qwen-download-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: 'http://127.0.0.1:' + server.address().port, path: join(root, 'weight') };
}

const bytes = Buffer.from('one exact pinned test weight');
const asset = { path: 'weight', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const get = (f, signal = new AbortController().signal) => downloadAsset(f.url, f.path, asset, () => {}, signal);

test('resumes the verified transfer after a dropped connection', async () => {
  const ranges = [];
  const f = await fixture((req, res) => {
    ranges.push(req.headers.range);
    if (ranges.length === 1) {
      res.writeHead(200, { 'Content-Length': bytes.length });
      res.write(bytes.subarray(0, 7));
      setTimeout(() => res.destroy(), 80);
    } else {
      const offset = Number(/bytes=(\d+)-/.exec(req.headers.range)[1]);
      res.writeHead(206, { 'Content-Range': 'bytes ' + offset + '-' + (bytes.length - 1) + '/' + bytes.length });
      res.end(bytes.subarray(offset));
    }
  });
  await get(f);
  expect(ranges).toEqual([undefined, 'bytes=7-']);
  expect(await readFile(f.path)).toEqual(bytes);
});

test('an ignored Range restarts cleanly, and concurrent setup reuses the completed file', async () => {
  let calls = 0;
  const f = await fixture((req, res) => {
    calls++;
    expect(req.headers.range).toBe('bytes=4-');
    setTimeout(() => res.end(bytes), 40);
  });
  await writeFile(f.path + '.part', bytes.subarray(0, 4));
  await Promise.all([get(f), get(f)]);
  expect(await readFile(f.path)).toEqual(bytes);
  expect(calls).toBe(1);
});

test('rejects corrupt content before activating and reacquires from byte zero', async () => {
  let tries = 0;
  const f = await fixture((_req, res) => res.end(++tries === 1 ? Buffer.alloc(bytes.length) : bytes));
  await get(f);
  expect(tries).toBe(2);
  expect(await readFile(f.path)).toEqual(bytes);
});
