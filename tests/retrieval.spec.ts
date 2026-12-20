import { describe, expect, it } from 'vitest'
import {
  buildBm25,
  cosineSimilarity,
  normalizeBm25,
  maximalMarginalRelevance,
  rank,
  rankWithLanes,
  reciprocalRankFusion,
  referenceMatcher,
  queryReferenceMatcher,
  tokenize,
} from '../src/knowledge/retrieval.js'
import { normalize } from '../src/knowledge/embed.js'
import { comparisonSubjects } from '../src/knowledge/comparison.js'

it('keeps complete reference numbers distinct from similar codes and free text', () => {
  const matches = referenceMatcher('XR-472')!
  const chunk = { id: 'a', baseId: 'b', docId: 'c', index: 2, text: '' }
  expect(matches({ ...chunk, text: 'See (xr-472).' })).toBe(true)
  expect(matches({ ...chunk, context: 'XR-472.pdf' })).toBe(true)
  for (const text of ['XR-4721', 'ZXR-472', 'XR-472-1', 'XR-472/3', 'XR-472B', 'XR-472_5', 'Y-472'])
    expect(matches({ ...chunk, text })).toBe(false)
  for (const value of ['2026-01-11', 'find XR-472', 'March', 'Release 3', 'A + 32'])
    expect(referenceMatcher(value)).toBeUndefined()
})

it('uses descriptive wording around one complete ID without choosing between different records', () => {
  const chunk = { id: 'a', baseId: 'b', docId: 'c', index: 2, text: 'Job XR-472.' }
  for (const query of ['XR-472 date', 'Did (xr-472) open?', 'XR-472 and xr-472']) {
    const matches = queryReferenceMatcher(query)
    expect(matches?.(chunk)).toBe(true)
    expect(matches?.({ ...chunk, text: 'Job XR-4721.' })).toBe(false)
  }
  for (const query of ['XR-472 and XR-471', '/XR-472/receipt', '2026-12-17', 'XR-472C', 'Open date']) {
    expect(queryReferenceMatcher(query)).toBeUndefined()
  }
})

describe('tokenize', () => {
  it('tokenizes latin words and CJK bigrams', () => {
    const tokens = tokenize('Knowledge 知识库 base')
    expect(tokens).toContain('knowledge')
    expect(tokens).toContain('知识')
    expect(tokens).toContain('识库')
    expect(tokens).toContain('base')
  })
})

describe('cosineSimilarity', () => {
  it('computes similarity between normalized vectors', () => {
    expect(cosineSimilarity(normalize([1, 0]), normalize([1, 0]))).toBeCloseTo(1, 5)
    expect(cosineSimilarity(normalize([1, 0]), normalize([0, 1]))).toBeCloseTo(0, 5)
  })
})

describe('buildBm25', () => {
  it('scores matching documents higher than unrelated ones', () => {
    const scorer = buildBm25([
      { id: 'a', text: 'the quick brown fox jumps over the lazy dog' },
      { id: 'b', text: 'completely unrelated content here' },
    ])
    const query = tokenize('quick brown fox')
    expect(scorer.score('a', query)).toBeGreaterThan(scorer.score('b', query))
    expect(normalizeBm25(scorer.score('a', query))).toBeGreaterThan(0)
  })
})

describe('rank', () => {
  const candidates = [
    { id: 'a', text: 'the quick brown fox jumps over the lazy dog', embedding: normalize([1, 0, 0]) },
    { id: 'b', text: 'a fox is a wild animal', embedding: normalize([0, 1, 0]) },
    { id: 'c', text: 'totally different topic', embedding: normalize([0, 0, 1]) },
  ]

  it('does not vote for lexical nonmatches in the memory fallback', () => {
    const options = { topK: 3, threshold: 0, mmr: false, mmrLambda: 0 }
    expect(rank('unrelated', candidates, { ...options, mode: 'lexical' })).toEqual([])
    const hybrid = rank('unrelated', [...candidates, { id: 'other', text: 'absent' }], {
      ...options, mode: 'hybrid', queryVector: [1, 0, 0],
    })
    expect(hybrid).toHaveLength(3)
    expect(hybrid.every(h => h.lexicalScore === undefined)).toBe(true)
  })

  it('ranks lexically', () => {
    const hits = rank('quick brown fox', candidates, { mode: 'lexical', topK: 3, threshold: 0, mmr: false, mmrLambda: 0 })
    expect(hits[0].id).toBe('a')
  })

  it('ranks by vector', () => {
    const hits = rank('fox', candidates, {
      mode: 'vector', topK: 3, threshold: 0, mmr: false, mmrLambda: 0, queryVector: normalize([1, 0, 0]),
    })
    expect(hits[0].id).toBe('a')
  })

  it('weights the vector order and its maximum score in memory', () => {
    const hits = rank('fox', [
      { id: 'lexical', text: 'fox fox fox', embedding: [0, 1] },
      { id: 'vector', text: 'the fox runs away quickly', embedding: [1, 0] },
    ], { mode: 'hybrid', topK: 2, threshold: 0, mmr: false, mmrLambda: 0, queryVector: [1, 0], rrfVectorWeight: 5 })
    expect(hits.map(hit => hit.id)).toEqual(['vector', 'lexical'])
    expect(hits[0]!.score).toBeCloseTo((5 / 61 + 1 / 62) / (6 / 61))
  })

  it('hybrid fuses both signals', () => {
    const hits = rank('fox', candidates, {
      mode: 'hybrid', topK: 3, threshold: 0, mmr: false, mmrLambda: 0, queryVector: normalize([1, 0, 0]),
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].score).toBeGreaterThan(0)
    expect(hits[0].vectorScore).toBeDefined()
    expect(hits[0].lexicalScore).toBeDefined()
  })

  it('applies a score threshold', () => {
    const hits = rank('fox', candidates, {
      mode: 'lexical', topK: 3, threshold: 0.9, mmr: false, mmrLambda: 0,
    })
    expect(hits.every(hit => hit.score >= 0.9)).toBe(true)
  })
})

describe('reciprocalRankFusion', () => {
  it('fuses multiple ranked lists', () => {
    const fused = reciprocalRankFusion([['a', 'b'], ['a', 'c']])
    expect(fused.get('a') ?? 0).toBeGreaterThan(fused.get('b') ?? 0)
  })

  it('scales each list by its weight', () => {
    const balanced = reciprocalRankFusion([['a', 'b'], ['b', 'a']])
    const weighted = reciprocalRankFusion([['a', 'b'], ['b', 'a']], [2, 1])
    // Weighting the first list lifts its top entry over the second list's.
    expect((weighted.get('a') ?? 0) - (weighted.get('b') ?? 0))
      .toBeGreaterThan((balanced.get('a') ?? 0) - (balanced.get('b') ?? 0))
  })
})

it('diversifies the same positions when a larger memory shortlist is kept for reranking', () => {
  const candidates = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), text: '', embedding: normalize([1, Math.sin(i), Math.cos(i)]),
  }))
  const options = { mode: 'vector' as const, topK: 5, threshold: 0, mmr: true, mmrLambda: 0.2, queryVector: [1, 0, 0] }
  const raw = rank('', candidates, { ...options, topK: 100, mmr: false })
  const byId = new Map(candidates.map(row => [row.id, row]))
  const expected = (target: number) => maximalMarginalRelevance(raw, byId, options.queryVector, options.mmrLambda, target).slice(0, 20)
  expect(expected(15)).not.toEqual(expected(60))
  expect(rankWithLanes('', candidates, options, 20).hits).toEqual(expected(15))
})

it('penalizes duplicates more at lower positive MMR relevance weights', () => {
  const hits = [{ id: 'a', score: 1 }, { id: 'b', score: 0.9 }, { id: 'c', score: 0.8 }, { id: 'd', score: 0.7 }]
  const rows = new Map([
    ['a', { embedding: [1, 0, 0] }], ['b', { embedding: [1, 0, 0] }],
    ['c', { embedding: [0, 1, 0] }], ['d', { embedding: [0, 0, 1] }],
  ])
  const rank = (weight: number) => maximalMarginalRelevance(hits, rows, [1, 0, 0], weight, 4).map(item => item.id)
  expect(rank(0.2)).toEqual(['a', 'c', 'd', 'b'])
  expect(rank(1)).toEqual(['a', 'b', 'c', 'd'])
})

it.each([1, 0.2])('retains lexical evidence at its fused rank with MMR weight %s', weight => {
  const hits = ['exact', 'a', 'stale', 'b', 'c'].map((id, i) => ({ id, score: 1 - i / 10 }))
  const rows = new Map([
    ['a', { embedding: [1, 0], embeddingModel: 'current' }],
    ['b', { embedding: [1, 0], embeddingModel: 'current' }],
    ['c', { embedding: [0, 1], embeddingModel: 'current' }],
    ['stale', { embedding: [1, 0], embeddingModel: 'old' }],
  ])
  const ranked = maximalMarginalRelevance(hits, rows, [1, 0], weight, 4, 'current')
  expect(ranked.map(hit => hit.id)).toEqual(weight === 1 ? ['exact', 'a', 'stale', 'b', 'c'] : ['exact', 'a', 'stale', 'c', 'b'])
})

it('ignores stale same-width embeddings from the lexical lane when diversifying hybrid hits', () => {
  const hits = [{ id: 'a', score: 1 }, { id: 'b', score: 0.9 }, { id: 'c', score: 0.8 }]
  const rows = new Map([
    ['a', { embedding: [1, 0], embeddingModel: 'current' }],
    ['b', { embedding: [1, 0], embeddingModel: 'current' }],
    ['c', { embedding: [0, 1], embeddingModel: 'previous' }],
  ])
  const ranked = maximalMarginalRelevance(hits, rows, [1, 0], 0.2, 3, 'current')
  expect(ranked.map(hit => hit.id)).toEqual(['a', 'b', 'c'])
})

describe('comparison subjects and in-memory parity', () => {
  it('extracts mixed-width versions, shared versions, and 4-way codes without weakening single-code precision', () => {
    expect(comparisonSubjects('Compare Atlas v2 and Hermes v10').map(s => s.text)).toEqual(['Atlas v2', 'Hermes v10'])
    expect(comparisonSubjects('Compare Atlas v2, Hermes v2 and Zephyr v3').map(s => s.text))
      .toEqual(['Atlas v2', 'Hermes v2', 'Zephyr v3'])
    expect(comparisonSubjects('Compare M1, M2, M3 and M4').map(s => s.text)).toEqual(['M1', 'M2', 'M3', 'M4'])
    expect(comparisonSubjects('What is v2 vs v3?').map(s => s.text)).toEqual(['v2', 'v3'])
    expect(comparisonSubjects('Compare EC2 v2 and S3 v2').map(s => s.text)).toEqual(['EC2 v2', 'S3 v2'])
    expect(comparisonSubjects('M1 throughput')).toEqual([])
    expect(comparisonSubjects('What is the P2 budget?')).toEqual([])
  })

  it('retrieves all subjects in mixed-width, shared-version, and 4-way in-memory BM25 comparisons while preserving M1 vs M10 precision', () => {
    const chunks = [
      { id: 'atlas2', text: 'Atlas v2 throughput is 120 req/s.' },
      { id: 'hermes2', text: 'Hermes v2 throughput is 200 req/s.' },
      { id: 'hermes10', text: 'Hermes v10 throughput is 950 req/s.' },
      { id: 'zephyr3', text: 'Zephyr v3 throughput is 410 req/s.' },
      { id: 'm1', text: 'M1 milestone completed in January.' },
      { id: 'm2', text: 'M2 milestone completed in February.' },
      { id: 'm3', text: 'M3 milestone completed in March.' },
      { id: 'm4', text: 'M4 milestone completed in April.' },
      { id: 'm10', text: 'M10 milestone completed in October.' },
    ]
    const opts = { mode: 'lexical' as const, topK: 4, threshold: 0, mmr: false, mmrLambda: 0.5 }
    const mixed = rank('Compare Atlas v2 and Hermes v10 throughput', chunks, opts)
    expect(mixed.map(h => h.id)).toEqual(expect.arrayContaining(['atlas2', 'hermes10']))

    const shared = rank('Compare Atlas v2, Hermes v2 and Zephyr v3 throughput', chunks, opts)
    expect(shared.map(h => h.id)).toEqual(expect.arrayContaining(['atlas2', 'hermes2', 'zephyr3']))

    const fourWay = rank('Compare M1, M2, M3 and M4 milestone', chunks, opts)
    expect(fourWay.map(h => h.id)).toEqual(expect.arrayContaining(['m1', 'm2', 'm3', 'm4']))

    const single = rank('M1 milestone', chunks, { ...opts, topK: 5 })
    expect(single.map(h => h.id)).toEqual(['m1'])
  })
})
