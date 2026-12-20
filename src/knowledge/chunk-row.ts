import { createHash } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import type { KnowledgeChunk } from './types.js'
import { searchTextOf } from './retrieval.js'
import { validSourceSpan } from './source-spans.js'

export const CHUNK_COLUMNS = 'chunk_id, doc_id, base_id, idx, text, heading, context, embedding, embedding_model, source_spans, processing_revision, heading_separator'

// Publication, recovery and legacy migration must persist the same evidence.
export const INSERT_CHUNK = 'INSERT INTO chunk (chunk_id, doc_id, base_id, idx, text, search_text, heading, context, embedding, embedding_model, embedding_text_hash, source_spans, processing_revision, heading_separator) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'

export function writeChunk(statement: StatementSync, chunk: KnowledgeChunk): void {
  const text = searchTextOf(chunk)
  statement.run(chunk.id, chunk.docId, chunk.baseId, chunk.index, chunk.text, text,
    chunk.heading ?? null, chunk.context ?? null, chunk.embedding?.length ? encodeEmbedding(chunk.embedding) : null,
    chunk.embedding?.length ? chunk.embeddingModel ?? null : null, chunk.embedding?.length ? hashEmbeddingText(text) : null,
    chunk.sourceSpans !== undefined ? JSON.stringify(chunk.sourceSpans) : null, chunk.processingRevision ?? null, chunk.headingSeparator ?? null)
}

// ── embedding BLOB codec (little-endian float32) ─────────────────────────────

export function encodeEmbedding(values: readonly number[]): Buffer {
  return Buffer.from(new Float32Array(values).buffer)
}

export function decodeEmbedding(blob: Buffer | null | undefined): number[] | undefined {
  const floats = decodeEmbeddingFloat32(blob)
  if (!floats) return undefined
  const values = new Array<number>(floats.length)
  for (let i = 0; i < floats.length; i++) values[i] = floats[i]!
  return values
}

/** Decode an embedding BLOB straight into a Float32Array (cache path). */
export function decodeEmbeddingFloat32(blob: Buffer | null | undefined): Float32Array | undefined {
  if (!blob?.byteLength || blob.byteLength % 4) return undefined
  const aligned = blob.byteOffset % 4 ? Uint8Array.from(blob) : blob
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4)
}

/**
 * Stable hash of the exact text fed to the embedding model — the dedup key for
 * vector reuse (Cherry's `embedding_text_hash` / decision A4). Two chunks with
 * the same hash + embedding model share one embedding, so a re-embed (reindex,
 * chunk-size change) reuses stored vectors instead of re-spending the API.
 * The hash covers the SAME text `embedTexts` receives (context + body), so an
 * identical hash guarantees an identical vector.
 */
export function hashEmbeddingText(text: string): string {
  return createHash('sha256').update('direct-v2\0').update(text, 'utf8').digest('hex')
}

export interface ChunkRow {
  chunk_id: string
  doc_id: string
  base_id: string
  idx: number
  text: string
  heading: string | null
  heading_separator: string | null
  context: string | null
  embedding: Buffer | null
  embedding_model: string | null
  source_spans: string | null
  processing_revision: string | null
}

export function rowToChunk(row: ChunkRow): KnowledgeChunk {
  const sourceSpans = decodeSourceSpans(row.source_spans, row.text.length, row.processing_revision)
  const chunk: KnowledgeChunk = {
    id: row.chunk_id,
    docId: row.doc_id,
    baseId: row.base_id,
    index: row.idx,
    text: row.text,
    ...(row.heading_separator != null ? { headingSeparator: row.heading_separator } : {}),
    ...(row.heading !== null ? { heading: row.heading } : {}),
    ...(row.context !== null ? { context: row.context } : {}),
    ...(sourceSpans !== undefined ? { sourceSpans } : {}),
    ...(row.processing_revision != null ? { processingRevision: row.processing_revision } : {}),
  }
  const embedding = decodeEmbedding(row.embedding)
  return {
    ...chunk,
    ...(embedding !== undefined ? { embedding } : {}),
    ...(row.embedding_model !== null ? { embeddingModel: row.embedding_model } : {}),
  }
}

function decodeSourceSpans(json: string | null, length: number, revision: string | null): KnowledgeChunk['sourceSpans'] {
  if (json == null) return undefined
  const value: unknown = JSON.parse(json)
  if (!Array.isArray(value) || !value.every(span => validSourceSpan(span) && span.chunkEnd <= length
    && (revision == null || span.revision === revision))) throw new Error('invalid persisted source spans')
  return value
}
