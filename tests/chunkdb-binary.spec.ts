import { afterEach, describe, expect, it, vi } from 'vitest'

const original = process.env.KB_VECTOR_CACHE_LIMIT

afterEach(() => {
  if (original === undefined) delete process.env.KB_VECTOR_CACHE_LIMIT
  else process.env.KB_VECTOR_CACHE_LIMIT = original
  vi.resetModules()
})

describe('ChunkDatabase binary coarse lane', () => {
  it('uses Hamming candidates and exact rescoring when the cache limit is exceeded', async () => {
    process.env.KB_VECTOR_CACHE_LIMIT = '1'
    vi.resetModules()
    const { ChunkDatabase } = await import('../src/knowledge/chunkdb.js')
    const db = new ChunkDatabase(':memory:')
    db.putChunkBatch([
      { id: 'a', docId: 'd1', baseId: 'b1', index: 0, text: 'a', embedding: [1, 0, 0, 0], embeddingModel: 'm' },
      { id: 'b', docId: 'd1', baseId: 'b1', index: 1, text: 'b', embedding: [0, 1, 0, 0], embeddingModel: 'm' },
      { id: 'c', docId: 'd2', baseId: 'b1', index: 2, text: 'c', embedding: [0, 0, 1, 0], embeddingModel: 'm' },
    ])
    const ranked = await db.vector([1, 0, 0, 0], ['b1'], 3)
    expect(ranked.hits[0]?.id).toBe('a')
    expect(ranked.hits[0]!.score).toBeGreaterThan(ranked.hits[1]!.score)
    const filtered = await db.vector([1, 0, 0, 0], ['b1'], 3, { excludeDocIds: ['d1'] })
    expect(filtered.hits.map(hit => hit.id)).toEqual(['c'])
    db.close()
  })
})
