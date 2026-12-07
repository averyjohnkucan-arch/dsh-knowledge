/**
 * Hybrid retrieval: lexical BM25 and (when an embedder is configured) vector
 * cosine, fused by weighted reciprocal rank fusion, optionally reranked by a
 * remote cross-encoder, then filtered through the caller's access checker.
 *
 * Access is applied twice: candidates are filtered before ranking (so a hit
 * the user cannot open never consumes a result slot), and the final winners
 * are re-checked after ranking and reranking.
 * @module dsh-knowledge/knowledge/retrieve
 */

import type { SearchHit, SearchResponse } from '../shared/types.js'
import { citationPath } from '../shared/citations.js'
import type { Config } from './config.js'
import { createEmbedder, dot, normalize } from './embed.js'
import type { Embedder } from './embed.js'
import type { Store } from './store.js'

export type AccessCheck = (documentIds: string[]) => Promise<Set<string>>

export interface SearchOptions {
  query: string
  baseIds: string[]
  topK: number
  mode: 'auto' | 'hybrid' | 'vector' | 'lexical'
  /**
   * Access-control strategy. `prefilter` checks the candidate pool before
   * fusion (steady, predictable); `postfilter` fuses first and checks the
   * ranked list only until enough visible hits are collected (fewer ACL
   * probes when much of the corpus is hidden).
   */
  aclMode?: 'prefilter' | 'postfilter'
}

const RRF_K = 60
const POOL = 60

export class Retriever {
  private readonly vectorCache = new Map<string, Array<{ chunkId: string; vector: Float32Array }>>()
  private readonly fetchImpl: typeof fetch

  constructor(
    private readonly store: Store,
    private readonly config: () => Config,
    fetchImpl?: typeof fetch,
  ) {
    this.fetchImpl = fetchImpl ?? fetch
  }

  invalidate(baseId?: string): void {
    if (baseId === undefined) this.vectorCache.clear()
    else this.vectorCache.delete(baseId)
  }

  async search(options: SearchOptions, access?: AccessCheck): Promise<SearchResponse> {
    const started = Date.now()
    const config = this.config()
    const mode: 'lexical' | 'vector' | 'hybrid' =
      options.mode === 'lexical' || options.mode === 'vector'
        ? options.mode
        : options.mode === 'auto'
          ? (this.embedder() ? 'hybrid' : 'lexical')
          : 'hybrid'

    const wantVector = mode !== 'lexical' && this.embedder() !== undefined
    const wantLexical = mode !== 'vector'

    const lexical = wantLexical
      ? this.store.lexicalSearch(options.baseIds, options.query, POOL * 2)
      : []
    const vector = wantVector
      ? await this.vectorLane(options.query, options.baseIds)
      : []
    const fusedAll = fuse(lexical, vector, config.rrfVectorWeight)

    // Access control runs in one of two orders (see SearchOptions.aclMode).
    const aclStarted = Date.now()
    const aclMode = options.aclMode ?? 'prefilter'
    const chunkCache = new Map<string, ReturnType<Store['getChunk']>>()
    const chunkOf = (chunkId: string): ReturnType<Store['getChunk']> => {
      if (!chunkCache.has(chunkId)) chunkCache.set(chunkId, this.store.getChunk(chunkId))
      return chunkCache.get(chunkId)
    }
    const docOf = (chunkId: string): string | undefined => chunkOf(chunkId)?.documentId
    const uniqueDocs = (candidates: readonly { chunkId: string }[]): string[] =>
      [...new Set(candidates.map(candidate => docOf(candidate.chunkId)).filter((id): id is string => !!id))]
    let checked = 0
    let hidden = 0
    let visible: Candidate[]

    if (!access) {
      visible = fuse(lexical, vector, config.rrfVectorWeight)
    } else if (aclMode === 'prefilter') {
      const ids = uniqueDocs([...lexical, ...vector])
      const allowed = await access(ids)
      checked = ids.length
      hidden = checked - allowed.size
      const keep = (candidate: { chunkId: string }): boolean => {
        const docId = docOf(candidate.chunkId)
        return docId !== undefined && allowed.has(docId)
      }
      visible = fuse(lexical.filter(keep), vector.filter(keep), config.rrfVectorWeight)
    } else {
      const target = Math.max(options.topK * 2, options.topK + 5)
      const batchSize = 32
      visible = []
      for (let offset = 0; offset < fusedAll.length && visible.length < target; offset += batchSize) {
        const batch = fusedAll.slice(offset, offset + batchSize)
        const ids = uniqueDocs(batch)
        const allowed = await access(ids)
        checked += ids.length
        hidden += ids.length - allowed.size
        for (const candidate of batch) {
          const docId = docOf(candidate.chunkId)
          if (docId !== undefined && allowed.has(docId)) visible.push(candidate)
        }
      }
    }
    const aclMs = Date.now() - aclStarted

    let ordered = visible.slice(0, Math.max(options.topK, config.topK))
    let reranked = false
    if (config.rerankModel && config.rerankBaseUrl && ordered.length > 1) {
      try {
        ordered = await this.rerank(options.query, ordered, config)
        reranked = true
      } catch {
        // Keep fusion order; reranking is an enhancement, never a requirement.
      }
    }

    // Final access re-check after ranking/reranking.
    if (access && ordered.length) {
      const docs = ordered
        .map(candidate => chunkOf(candidate.chunkId)?.documentId)
        .filter((id): id is string => !!id)
      if (docs.length) {
        const finalAllowed = await access([...new Set(docs)])
        ordered = ordered.filter(candidate => {
          const chunk = chunkOf(candidate.chunkId)
          return chunk !== undefined && finalAllowed.has(chunk.documentId)
        })
      }
    }

    const hits: SearchHit[] = []
    for (const candidate of ordered) {
      const chunk = chunkOf(candidate.chunkId)
      if (!chunk) continue
      const vectorScore = candidate.vectorScore ?? null
      if (config.similarityThreshold > 0 && vectorScore !== null && vectorScore < config.similarityThreshold && candidate.lexicalScore === null) {
        continue
      }
      hits.push({
        chunkId: chunk.id,
        documentId: chunk.documentId,
        baseId: chunk.baseId,
        title: chunk.title,
        heading: chunk.heading,
        text: chunk.text,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        score: candidate.score,
        lexicalScore: candidate.lexicalScore,
        vectorScore,
        citation: citationPath(chunk.documentId, chunk.id, chunk.revision),
      })
      if (hits.length >= options.topK) break
    }

    return {
      hits,
      mode,
      tookMs: Date.now() - started,
      acl: access ? { checked, hidden, ms: aclMs, mode: aclMode } : undefined,
      reranked,
    }
  }

  private embedder(): Embedder | undefined {
    return createEmbedder(this.config())
  }

  private async vectorLane(query: string, baseIds: string[]): Promise<Array<{ chunkId: string; score: number }>> {
    const embedder = this.embedder()
    if (!embedder) return []
    const [queryVector] = await embedder.embed([query])
    if (!queryVector) return []

    const scored: Array<{ chunkId: string; score: number }> = []
    for (const baseId of baseIds) {
      let entries = this.vectorCache.get(baseId)
      if (!entries) {
        entries = this.store.vectorEntries([baseId])
        this.vectorCache.set(baseId, entries)
      }
      for (const entry of entries) {
        scored.push({ chunkId: entry.chunkId, score: dot(queryVector, entry.vector) })
      }
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, POOL * 2)
  }

  private async rerank(
    query: string,
    candidates: Array<{ chunkId: string; score: number; lexicalScore: number | null; vectorScore: number | null }>,
    config: Config,
  ): Promise<Array<{ chunkId: string; score: number; lexicalScore: number | null; vectorScore: number | null }>> {
    const documents = candidates.map(candidate => {
      const chunk = this.store.getChunk(candidate.chunkId)
      return chunk ? (chunk.heading ? `${chunk.heading}\n\n${chunk.text}` : chunk.text).slice(0, 4000) : ''
    })
    const response = await this.fetchImpl(`${config.rerankBaseUrl.replace(/\/+$/, '')}/rerank`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.rerankApiKey ? { authorization: `Bearer ${config.rerankApiKey}` } : {}),
      },
      body: JSON.stringify({ model: config.rerankModel, query, documents, top_n: documents.length }),
    })
    if (!response.ok) throw new Error(`Rerank failed (${response.status})`)
    const body = (await response.json()) as { results?: Array<{ index: number; relevance_score: number }> }
    const scores = new Map<number, number>()
    for (const result of body.results ?? []) {
      if (Number.isInteger(result.index) && Number.isFinite(result.relevance_score)) {
        scores.set(result.index, result.relevance_score)
      }
    }
    if (scores.size !== candidates.length) throw new Error('Rerank returned an incomplete result set')
    return candidates
      .map((candidate, index) => ({ ...candidate, score: scores.get(index)! }))
      .sort((a, b) => b.score - a.score)
  }
}

interface Candidate {
  chunkId: string
  score: number
  lexicalScore: number | null
  vectorScore: number | null
}

/** Weighted reciprocal rank fusion. */
function fuse(
  lexical: Array<{ chunkId: string; score: number }>,
  vector: Array<{ chunkId: string; score: number }>,
  vectorWeight: number,
): Candidate[] {
  const fused = new Map<string, Candidate>()
  const add = (chunkId: string, rank: number, weight: number, kind: 'lexical' | 'vector', raw: number): void => {
    const existing = fused.get(chunkId) ?? { chunkId, score: 0, lexicalScore: null, vectorScore: null }
    existing.score += weight / (RRF_K + rank + 1)
    if (kind === 'lexical') existing.lexicalScore = raw
    else existing.vectorScore = raw
    fused.set(chunkId, existing)
  }
  lexical.forEach((candidate, index) => add(candidate.chunkId, index, 1, 'lexical', candidate.score))
  vector.forEach((candidate, index) => add(candidate.chunkId, index, Math.max(0, vectorWeight), 'vector', candidate.score))
  return [...fused.values()].sort((a, b) => b.score - a.score)
}

export { normalize }
