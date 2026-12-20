import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import type { LexicalReader } from '../src/knowledge/lexical-reader.js'
import { cosineFloat32, magnitude } from '../src/knowledge/vector-cache.js'
import { collectCandidates, packPage } from '../src/knowledge/vector-quantization.js'
import { rowToChunk } from '../src/knowledge/chunk-row.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.resetModules()
})

async function open(path = ':memory:') {
  vi.stubEnv('KB_VECTOR_CACHE_LIMIT', '1')
  vi.resetModules()
  const { ChunkDatabase } = await import('../src/knowledge/chunkdb.js')
  return new ChunkDatabase(path)
}

const reader = (db: ChunkDatabase) => vi.spyOn((db as unknown as { reader: LexicalReader }).reader, 'execute')
const chunk = (i: number, embedding: number[]) => ({
  id: String(i), text: 'passage', index: i, docId: 'd', baseId: 'b', embeddingModel: 'model', embedding,
})

describe('bounded int8 pages', () => {
  it('eliminates distant vectors while retaining every possible winner across scales and odd widths', () => {
    const vector = (i: number) => Float32Array.from({ length: 53 }, (_, j) =>
      Math.sin((i + 1) * (j + 1)) * 10 ** (i % 63 - 31))
    const rows = Array.from({ length: 128 }, (_, i) => ({ seq: i + 1, blob: new Uint8Array(vector(i).buffer) }))
    const data = packPage(rows, 53)
    for (let i = 0; i < 8; i++) {
      const query = vector(i)
      const norm = magnitude(query)
      const candidates: number[] = []
      collectCandidates(0, 53, rows.length, data, query, norm, 0.15, undefined, candidates)
      expect(candidates.length).toBeLessThan(64)
      for (let n = 0; n < rows.length; n++) {
        if (cosineFloat32(query, vector(n), norm) > 0.15) expect(candidates).toContain(n + 1)
      }
    }
  })

  it('finds an exact winner after thousands of identical codes and applies document/model/omission filters before limits', async () => {
    const db = await open()
    const fallback = reader(db)
    try {
      // Both directions quantize to [127, 0, 0]. Even the code of the true
      // winner scores below the exact cosine of every distractor.
      const q = [1, 0.001, 0.002]
      db.putChunkBatch([
        ...Array.from({ length: 2_050 }, (_, i) => chunk(i, [1, 0.002, 0.001])),
        { ...chunk(2050, q), docId: 'hidden' },
        { ...chunk(2051, q), embeddingModel: 'wrong' },
        chunk(2052, q), chunk(2053, [0, 0]), chunk(2054, q),
        chunk(2055, [0, 0, 0]), chunk(2056, new Array(8193).fill(1)),
      ])
      const ranked = await db.vector(q, ['b'], 3, {
        encoder: 'model', excludeChunkIds: ['2052'], docIds: ['d', 'hidden'], excludeDocIds: ['hidden'],
      })
      expect(ranked.total).toBe(2052)
      expect(ranked.hits.map(hit => hit.id)).toEqual(['2054', '0', '1'])
      expect(ranked.hits[0].score).toBeCloseTo(1, 14)
      expect((await db.vector(q, ['b'], 0)).total).toBe(2057)
      expect((await db.vector([0, 0, 0], ['b'], 2)).hits.map(hit => hit.id)).toEqual(['0', '1'])
      expect(fallback).not.toHaveBeenCalled()
    } finally { db.close() }
  })

  it('falls back to an exact snapshot for an overlapping replacement or an oversized query', async () => {
    const db = await open()
    const fallback = reader(db)
    try {
      const wide = new Array(8_193).fill(1)
      db.putChunkBatch([...Array.from({ length: 1_025 }, (_, i) => chunk(i, [0, 1])), chunk(1025, wide)])
      await db.vector([1, 0], ['b'], 1)
      const scans: number[] = []
      const pending = db.vector([1, 0], ['b'], 1, { encoder: 'model', onVectorScan: n => scans.push(n) })
      await new Promise(resolve => setImmediate(resolve))
      db.putChunkBatch([chunk(0, [1, 0])])
      expect(await pending).toMatchObject({ total: 1_025, hits: [{ id: '0', score: 1 }] })
      // The exact snapshot fallback must not silently drop progress work.
      expect(Math.max(...scans)).toBe(1_025)
      const wideScans: number[] = []
      expect(await db.vector(wide, ['b'], 1, { encoder: 'model', onVectorScan: n => wideScans.push(n) }))
        .toMatchObject({ total: 1, hits: [{ id: '1025' }] })
      expect(Math.max(...wideScans)).toBe(1)
      expect(fallback).toHaveBeenCalledTimes(2)
    } finally { db.close() }
  })

  it('resumes a cancelled build, reopens without rewriting, and invalidates only committed changes, even across VACUUM', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-vector-pages-'))
    const path = join(dir, 'chunks.sqlite')
    let db = await open(path)
    const writer = new DatabaseSync(path)
    const pageCount = () => writer.prepare('SELECT sum(size) AS n FROM vector_page_v2').get()?.n
    try {
      db.putChunkBatch(Array.from({ length: 1100 }, (_, i) => chunk(i, [0, 1])))
      const stop = new AbortController()
      setImmediate(() => stop.abort())
      await expect(db.vector([1, 0], ['b'], 2, undefined, undefined, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(pageCount()).toBeGreaterThan(0)
      expect(pageCount()).toBeLessThan(1100)
      db.close()
      db = await open(path)
      expect((await db.vector([1, 0], ['b'], 1)).total).toBe(1100)
      expect(pageCount()).toBe(1100)
      db.close()
      db = await open(path)
      const fallback = reader(db)
      const version = () => writer.prepare('PRAGMA data_version').get()?.data_version
      const prior = version()
      await db.vector([1, 0], ['b'], 1)
      expect(version()).toBe(prior)
      writer.exec("BEGIN; DELETE FROM chunk WHERE chunk_id = '6'; ROLLBACK")
      expect(pageCount()).toBe(1100)
      writer.exec("DELETE FROM chunk WHERE chunk_id = '0'; VACUUM")
      writer.prepare("UPDATE chunk SET embedding = ? WHERE chunk_id = '1099'").run(new Uint8Array(Float32Array.of(1, 0).buffer))
      expect(pageCount()).toBeLessThan(1099)
      expect(await db.vector([1, 0], ['b'], 1)).toMatchObject({ total: 1099, hits: [{ id: '1099' }] })
      expect(pageCount()).toBe(1099)
      expect(fallback).not.toHaveBeenCalled()
      // Corrupt derived data must never hide a source hit.
      writer.exec('UPDATE vector_page_v2 SET data = zeroblob(length(data)) WHERE block = (SELECT max(block) FROM vector_page_v2)')
      expect(await db.vector([1, 0], ['b'], 1)).toMatchObject({ total: 1099, hits: [{ id: '1099' }] })
      expect(fallback).toHaveBeenCalledOnce()
      expect((await db.vector([1, 0], ['b'], 1)).hits[0].id).toBe('1099')
      expect(fallback).toHaveBeenCalledOnce()
    } finally {
      writer.close()
      db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 4 })
    }
  })

  it('safely decodes float32 embeddings from unaligned Uint8Array slices (byteOffset % 4 !== 0)', () => {
    const raw = new Float32Array([0.5, -0.25, 1.0])
    const padded = new Uint8Array(raw.byteLength + 1)
    padded.set(new Uint8Array(raw.buffer), 1)
    const unaligned = Buffer.from(padded.buffer, 1)
    expect(unaligned.byteOffset % 4).toBe(1)

    const parsed = rowToChunk({
      chunk_id: 'c1', doc_id: 'd1', base_id: 'b1', idx: 0, text: 'hello',
      heading: null, heading_separator: null, context: null,
      embedding: unaligned, embedding_model: 'model',
      source_spans: null, processing_revision: null,
    })
    expect(parsed.embedding).toEqual([0.5, -0.25, 1])

    // Also verify packPage handles unaligned blobs without throwing RangeError.
    const packed = packPage([{ seq: 1, blob: unaligned }], 3)
    expect(packed.byteLength).toBeGreaterThan(0)
  })
})
