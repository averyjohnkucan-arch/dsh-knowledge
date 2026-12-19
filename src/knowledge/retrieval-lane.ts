import type { KnowledgeChunk } from './types.js'

/** One candidate returned by a retrieval lane: a chunk plus its lane score. */
export interface LaneHit extends KnowledgeChunk {
  score: number
  /** Positive whole-word BM25 evidence before normalization and fusion. */
  wordScore?: number
}

export interface LaneResult {
  /** Size of the scanned candidate pool (the pre-limit corpus). */
  total: number
  hits: LaneHit[]
  /** The lexical lane narrowed its results to locally corroborated matches. */
  focused?: boolean
}

/** Document selection shared by lexical and vector candidate retrieval. */
export interface RetrievalDocumentFilter {
  readonly focus?: boolean
  /** @deprecated Vector retrieval always searches the entire authorized scope. */
  readonly globalVector?: boolean
  readonly onVectorScan?: (scanned: number) => void
  readonly timing?: boolean
  readonly excludeChunkIds?: readonly string[]
  /** A query vector is comparable only within its generating model. */
  readonly encoder?: string
  /** Absent means unrestricted; an empty array matches no documents. */
  readonly docIds?: readonly string[]
  /** Exact ids removed before counting, scoring, or limiting candidates. */
  readonly excludeDocIds?: readonly string[]
}

export interface RetrievalLane {
  /** FTS5 BM25 hits over the scope (score normalized into [0, 1)). */
  lexical(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult>
  /** Cosine hits from cached vectors or bounded int8 page scans. */
  vector(embedding: readonly number[], baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult>
}

/**
 * SQL fragment + params narrowing a chunk query to a document subset, or
 * `null` when unrestricted. Each id set uses one JSON parameter, so large
 * metadata filters do not exceed SQLite's bound-parameter limit.
 */
export function docFilterSql(filter: RetrievalDocumentFilter | undefined, column: 'doc_id' | 'c.doc_id'): { sql: string; params: string[] } | null {
  if (filter === undefined) return null
  if (filter.docIds !== undefined && filter.docIds.length === 0) return { sql: ' AND 0 = 1', params: [] }
  const conditions: string[] = []
  const params: string[] = []
  if (filter.docIds !== undefined) {
    conditions.push(` AND ${column} IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.docIds))
  }
  if (filter.excludeDocIds !== undefined && filter.excludeDocIds.length > 0) {
    conditions.push(` AND ${column} NOT IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.excludeDocIds))
  }
  if (filter.excludeChunkIds?.length) {
    const chunk = column === 'c.doc_id' ? 'c.chunk_id' : 'chunk_id'
    conditions.push(` AND ${chunk} NOT IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.excludeChunkIds))
  }
  return conditions.length > 0 ? { sql: conditions.join(''), params } : null
}

export function throwIfDeadlineExpired(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
  }
}
