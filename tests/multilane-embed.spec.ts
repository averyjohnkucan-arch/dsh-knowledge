import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { MultiLaneEmbedder, resolveEmbeddingLaneDescriptors } from '../src/knowledge/multilane-embed.js'

const workerPath = fileURLToPath(new URL('./fixtures/fake-embed-worker.mjs', import.meta.url))

const roots: string[] = []
const pools: MultiLaneEmbedder[] = []

async function poolFor(lanes: string, options: { timeoutMs?: number; python?: string; env?: NodeJS.ProcessEnv } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-multilane-'))
  roots.push(root)
  const log = join(root, 'batches.log')
  const pids = join(root, 'pids.log')
  const pool = new MultiLaneEmbedder({
    python: options.python ?? process.execPath,
    modelDir: root,
    workerPath,
    lanes,
    cpuInstances: 2,
    timeoutMs: options.timeoutMs ?? 5_000,
    logger: { warn: () => {} },
    env: { ...process.env, ...options.env, FAKE_EMBED_LOG: log, FAKE_EMBED_PID_FILE: pids },
  })
  pools.push(pool)
  return { pool, root, log, pids }
}

interface RecordedBatch {
  device: string
  texts: string[]
}

function batches(log: string): RecordedBatch[] {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as RecordedBatch)
}

function recordedTexts(log: string): RecordedBatch[] {
  return batches(log).filter(batch => batch.texts.every(text => text.startsWith('text-')))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('resolveEmbeddingLaneDescriptors', () => {
  it('resolves auto, explicit, empty, and single-device topologies', () => {
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'auto', cpuInstances: 2, cores: 16, npuAvailable: true }).map(lane => lane.device))
      .toEqual(['GPU.0', 'NPU', 'CPU', 'CPU'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'auto', cpuInstances: 2, cores: 16, npuAvailable: false }).map(lane => lane.device))
      .toEqual(['GPU.0', 'CPU', 'CPU'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'cpu:3' }).map(lane => lane.device))
      .toEqual(['CPU', 'CPU', 'CPU'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: '' })).toEqual([])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'npu', device: 'cpu', cpuInstances: 1 }).map(lane => lane.kind))
      .toEqual(['cpu'])
    expect(resolveEmbeddingLaneDescriptors({ lanes: 'npu', device: 'igpu' }).map(lane => lane.device))
      .toEqual(['GPU.0'])
  })
})

describe('MultiLaneEmbedder', () => {
  it('drains a bulk call through every lane with 8/1 batch caps and preserves order', async () => {
    const { pool, root, log } = await poolFor('igpu,npu,cpu:2')
    const texts = Array.from({ length: 20 }, (_, index) => `text-${index}`)
    const vectors = await pool.embed(texts)
    expect(vectors.map(vector => vector[0])).toEqual(texts.map((_, index) => index + 1))

    const seen = recordedTexts(log)
    expect(seen.some(batch => batch.device === 'igpu' && batch.texts.length === 8)).toBe(true)
    expect(seen.some(batch => batch.device === 'npu')).toBe(true)
    expect(seen.filter(batch => batch.device === 'npu').every(batch => batch.texts.length === 1)).toBe(true)
    expect(seen.some(batch => batch.device === 'cpu')).toBe(true)
    expect(seen.every(batch => batch.texts.length <= 8)).toBe(true)

    const status = pool.status()
    expect(status.modelDir).toBe(root)
    expect(status.configured).toBe('igpu,npu,cpu:2')
    expect(status.lanes.map(lane => lane.device)).toEqual(['GPU.0', 'NPU', 'CPU', 'CPU'])
    for (const lane of status.lanes) {
      expect(lane.enabled).toBe(true)
      expect(lane.qualified).toBe(true)
      expect(lane.completed).toBeGreaterThan(0)
      expect(lane.pending).toBe(0)
    }
    expect(status.texts).toBe(20)
    expect(status.throughput).toBeGreaterThan(0)
    expect(status.lastDevice).toBeDefined()
  }, 15_000)

  it('prefers the NPU for a single-text query and leaves the other lanes idle', async () => {
    const { pool, log } = await poolFor('igpu,npu,cpu:1')
    const [vector] = await pool.embed(['text-42'])
    expect(vector?.[0]).toBe(43)

    const status = pool.status()
    expect(status.lanes.find(lane => lane.device === 'NPU')?.completed).toBe(1)
    expect(status.lanes.find(lane => lane.device === 'GPU.0')?.completed).toBe(0)
    expect(status.lanes.find(lane => lane.device === 'CPU')?.completed).toBe(0)
    const query = recordedTexts(log)
    expect(query).toHaveLength(1)
    expect(query[0]?.device).toBe('npu')
  })

  it('disables a failing lane and requeues its texts once to a live lane', async () => {
    const { pool } = await poolFor('igpu,cpu:1')
    const [vector] = await pool.embed(['__fail_igpu__ text-7'])
    expect(vector?.[0]).toBe(8)

    const status = pool.status()
    const igpu = status.lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(false)
    expect(igpu?.qualified).toBe(false)
    expect(igpu?.lastError).toContain('fake igpu failure')
    const cpu = status.lanes.find(lane => lane.device === 'CPU')
    expect(cpu?.enabled).toBe(true)
    expect(cpu?.completed).toBe(1)

    // The surviving lane keeps serving later calls.
    const [next] = await pool.embed(['text-2'])
    expect(next?.[0]).toBe(3)
  })

  it('disables a lane that fails qualification and keeps the remaining lanes', async () => {
    const { pool } = await poolFor('igpu,cpu:1', { env: { FAKE_EMBED_DISABLE_DEVICE: 'igpu' } })
    const [vector] = await pool.embed(['text-3'])
    expect(vector?.[0]).toBe(4)
    const status = pool.status()
    const igpu = status.lanes.find(lane => lane.device === 'GPU.0')
    expect(igpu?.enabled).toBe(false)
    expect(igpu?.qualified).toBe(false)
    expect(igpu?.lastError).toBeDefined()
    const cpu = status.lanes.find(lane => lane.device === 'CPU')
    expect(cpu?.enabled).toBe(true)
    expect(cpu?.completed).toBe(1)
  }, 10_000)

  it('treats a lane timeout as a failure and retries on another lane', async () => {
    const { pool } = await poolFor('npu,cpu:1', { timeoutMs: 150 })
    const [vector] = await pool.embed(['__hang_npu__ text-5'])
    expect(vector?.[0]).toBe(6)
    const npu = pool.status().lanes.find(lane => lane.device === 'NPU')
    expect(npu?.enabled).toBe(false)
    expect(npu?.lastError).toContain('timed out')
  }, 10_000)

  it('rejects when the last lane fails', async () => {
    const { pool } = await poolFor('igpu')
    await expect(pool.embed(['__fail_igpu__ text-1'])).rejects.toThrow('fake igpu failure')
    expect(pool.status().lanes[0]?.enabled).toBe(false)
    // A later call must not wait for a lane that no longer exists.
    await expect(pool.embed(['text-2'])).rejects.toThrow('no live lanes')
  })

  it('reports a clear error when no lane can start', async () => {
    const { pool } = await poolFor('cpu:1', { python: join(tmpdir(), 'dsh-multilane-missing-python') })
    await expect(pool.embed(['text-1'])).rejects.toThrow('multi-lane embedding is unavailable')
    expect(pool.status().lanes[0]?.enabled).toBe(false)
  }, 10_000)

  it('kills every lane child on dispose and rejects later work', async () => {
    const { pool, pids } = await poolFor('igpu,npu,cpu:2')
    await pool.embed(['text-1', 'text-2'])
    const children = readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number)
    expect(children.length).toBeGreaterThanOrEqual(4)
    expect(children.every(isAlive)).toBe(true)

    await pool.dispose()
    for (const pid of children) expect(isAlive(pid)).toBe(false)
    expect(pool.status().lanes).toEqual([])
    await expect(pool.embed(['text-3'])).rejects.toThrow('disposed')
  }, 15_000)
})
