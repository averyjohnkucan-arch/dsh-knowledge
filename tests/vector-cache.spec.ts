import { describe, expect, it } from 'vitest'
import { BestScores } from '../src/knowledge/vector-cache.js'

describe('bounded vector ranking', () => {
  it('agrees with stable sorting across negative scores, ties and multiple trims', () => {
    const rows = Array.from({ length: 8_100 }, (_, i) => ({ id: String(i), score: -((i * 37 + i % 17) % 149) }))
    for (const k of [0, 1, 6, 80, 512, 10_000]) {
      const scores = new BestScores(k)
      for (const row of rows) scores.offer(row.id, row.score)
      expect(scores.winners()).toEqual([...rows].sort((a, b) => b.score - a.score).slice(0, k))
    }
  })

  it('prunes only after the requested number of exact winners is available', () => {
    const scores = new BestScores(2)
    scores.offer('first', 0.5)
    expect(scores.cutoff()).toBe(-Infinity)
    scores.offer('second', 0.3)
    expect(scores.cutoff()).toBe(0.3)
    scores.offer('third', 0.7)
    expect(scores.cutoff()).toBe(0.5)
    expect(new BestScores(0).cutoff()).toBe(Infinity)
  })
})
