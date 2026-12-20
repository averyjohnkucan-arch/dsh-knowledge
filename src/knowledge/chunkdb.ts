/**
 * SQLite stores document payloads and published passages alongside staged
 * generations. The host domain holds the base definitions and settings.
 * The external-content FTS5 trigram index covers context and body text.
 * Embeddings are little-endian float32 blobs. Large bases use persisted
 * int8 pages to rule out noncompetitive rows before exact cosine scoring.
 * @module dsh-knowledge/knowledge/chunkdb
 */

import { storageLimitBytes } from './bounds.js'
import { WalCheckpoint } from './wal-checkpoint.js'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { CitationWordStore } from './citation-word-store.js'
import { closeSync, mkdirSync, openSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ResearchCall, ResearchJournalEntry, ResearchOutcome } from './research-journal.js'
import { ResearchJournalStore } from './research-journal-store.js'
import type { KnowledgeChunk, KnowledgeDocument } from './types.js'
import { LexicalReader } from './lexical-reader.js'
import { prepareVectorPages, searchVectorPages } from './vector-pages.js'
import { MAX_DIMENSIONS } from './vector-quantization.js'
import { BestScores, cosineFloat32, magnitude, VectorCache } from './vector-cache.js'
import type { DocumentHeader } from './document-header.js'
import { validSourceSpan } from './source-spans.js'
import { searchTextOf } from './retrieval.js'
import {
  CHUNK_COLUMNS, INSERT_CHUNK, type ChunkRow, decodeEmbedding, decodeEmbeddingFloat32,
  encodeEmbedding, hashEmbeddingText, rowToChunk, writeChunk,
} from './chunk-row.js'
import {
  docFilterSql, throwIfDeadlineExpired,
  type LaneHit, type LaneResult, type RetrievalDocumentFilter, type RetrievalLane,
} from './retrieval-lane.js'
import { executeLexical } from './lexical-sql.js'
import { installChunkFts, installPassageCounts } from './chunk-fts.js'

export { hashEmbeddingText } from './chunk-row.js'
export type { LaneHit, LaneResult, RetrievalDocumentFilter, RetrievalLane } from './retrieval-lane.js'
export { searchTextOf } from './retrieval.js'

/** Resolve the chunk database path: explicit config, else `<DSH_HOME>/storages/`. */
export function resolveChunkStorePath(explicit: string | undefined): string {
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  return join(dshHome(), 'storages', 'knowledge-chunks.sqlite')
}

/** Legacy location of the old unit file whose chunks table feeds the one-time migration. */
export function legacyChunkFilePath(): string {
  return join(dshHome(), 'storages', 'knowledge.json')
}

function dshHome(): string {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
}

/** Max bound parameters per reuse query (SQLite's limit is ~999; Cherry uses 500). */
const EMBEDDING_HASH_QUERY_BATCH = 500

/** Document rows per migration transaction: bounded WAL growth for a large
 *  one-time domain→SQLite copy, and each batch is independently committed, so
 *  a crash resumes with an idempotent upsert instead of restarting. */
const DOCUMENT_MIGRATION_BATCH = 500

/** Payloads fetched per document-cache fill query (under SQLite's parameter cap). */
const DOCUMENT_CACHE_BATCH = 500

// Store the searchable metadata in a covering SQLite index. The trim set is
// ECMAScript WhiteSpace + LineTerminator, matching rawText?.trim() on writes.
function headerProjection(column: 'payload' | 'next_document'): string {
  const whitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)'
  return `json_set(json_remove(${column}, '$.rawText'),
    '$.hasRawText', json_type(${column}, '$.rawText') IS NOT NULL,
    '$.hasNonemptyText', coalesce(trim(json_extract(${column}, '$.rawText'), ${whitespace}) <> '', 0))`
}
const DOCUMENT_HEADER_SQL = headerProjection('payload')
const PENDING_HEADER_SQL = headerProjection('next_document')

function decodeHeader(json: string): DocumentHeader {
  const header = JSON.parse(json) as DocumentHeader
  return { ...header, hasRawText: !!header.hasRawText, hasNonemptyText: !!header.hasNonemptyText }
}

/** Chunk rows deleted per statement (each row fires the FTS tombstone trigger). */
const DELETE_BATCH_SIZE = 2000
/** Yield the host event loop after this much cumulative delete time (Cherry's budget). */
const DELETE_YIELD_BUDGET_MS = 50

/**
 * VACUUM only when the freelist is BOTH a large share of the file AND a
 * meaningful byte count (Cherry's thresholds): a tiny delete must not pay for
 * a whole-file rewrite whose freed pages a later index would reuse anyway.
 * Below either bound, reclaim just truncates the WAL (cheap, returns nothing).
 */
const VACUUM_MIN_FREELIST_RATIO = 0.2
const VACUUM_MIN_FREED_BYTES = 8 * 1024 * 1024

const integerPragmas = {
  data_version: 'PRAGMA data_version',
  page_size: 'PRAGMA page_size',
  page_count: 'PRAGMA page_count',
  freelist_count: 'PRAGMA freelist_count',
}

// ── the store ────────────────────────────────────────────────────────────────

export type StagedHeader = Pick<KnowledgeDocument, 'id' | 'baseId' | 'createdAt' | 'rawFilePath'> & { revision?: string }

export interface StagedDocumentGeneration {
  readonly document: KnowledgeDocument
  readonly chunks: KnowledgeChunk[]
}

export interface PendingDocumentGeneration {
  readonly document: KnowledgeDocument
  readonly previousCreatedAt: number
}

export function validateRebuildTarget(marker: KnowledgeDocument, candidate: KnowledgeDocument): void {
  if (!marker.incomplete || marker.id !== candidate.id || marker.baseId !== candidate.baseId
    || marker.createdAt !== candidate.createdAt || marker.sourceType !== candidate.sourceType) {
    throw new Error('invalid_rebuild_candidate')
  }
}

export function validateDocumentGeneration(doc: KnowledgeDocument, chunks: readonly KnowledgeChunk[], complete = false): void {
  if (complete && doc.chunkCount !== chunks.length) throw new Error('document generation chunk count mismatch')
  let encoder: string | undefined
  const ids = new Set<string>()
  const indices = new Set<number>()
  for (const chunk of chunks) {
    if (chunk.docId !== doc.id || chunk.baseId !== doc.baseId || ids.has(chunk.id) || indices.has(chunk.index)
      || !Number.isSafeInteger(chunk.index) || chunk.index < 0 || (complete && chunk.index >= chunks.length)
      || chunk.processingRevision !== doc.processing?.revision
      || !(chunk.sourceSpans ?? []).every(span => validSourceSpan(span) && span.chunkEnd <= chunk.text.length
        && span.revision === chunk.processingRevision)) throw new Error('invalid document generation')
    if (complete && chunk.embedding?.length) {
      if (!chunk.embeddingModel?.trim()) throw new Error('missing document generation encoder')
      const key = JSON.stringify([chunk.embeddingModel, chunk.embedding.length])
      if (encoder !== undefined && encoder !== key) throw new Error('inconsistent document generation encoder')
      encoder = key
    }
    ids.add(chunk.id)
    indices.add(chunk.index)
  }
}

/** Legacy bulk writes replace every distinct (base, document) pair in the batch. */
export function chunkScopes(chunks: readonly KnowledgeChunk[]): Map<string, Set<string>> {
  const scopes = new Map<string, Set<string>>()
  for (const { baseId, docId } of chunks) {
    let ids = scopes.get(baseId)
    if (!ids) scopes.set(baseId, ids = new Set())
    ids.add(docId)
  }
  return scopes
}

/** One UTC day of metered search usage (admin timeseries). */
export interface UsageTimeseriesPoint {
  /** UTC calendar day, `YYYY-MM-DD`. */
  date: string
  searches: number
  tokens: number
  totalMs: number
}

/** The chunk store: bounded SQL reads, single-transaction writes. */
const managedGraphRow = "json_extract(payload, '$.sharePointDriveId') IS NOT NULL OR json_extract(payload, '$.sharePointItemId') IS NOT NULL"
const withheldGraphRow = "json_extract(payload, '$.sharePointWithheld') = 1"
const graphDriveKey = "coalesce(json_extract(payload, '$.sharePointDriveId'), '')"

export class ChunkDatabase implements RetrievalLane {
  readonly citationWords: CitationWordStore
  private readonly db: DatabaseSync
  private readonly reader: LexicalReader
  private readonly research: ResearchJournalStore

  /** Track writes overlapping a scan so readers can discard stale scores.
   * Large bases store derived vector pages in SQLite instead of the heap. */
  private readonly vectorScans = new Set<{ scope: ReadonlySet<string>; changed: boolean }>()
  private readonly vectorCache = new Map<string, VectorCache>()
  /** Prepared upsert reused by single-row and bulk document writes. */
  private documentUpsertStatement: ReturnType<DatabaseSync['prepare']> | undefined
  /** Cache decoded rows to avoid repeatedly parsing the same documents.
   * Local writes update entries. PRAGMA data_version detects external commits. */
  private readonly documentCache = new Map<string, KnowledgeDocument>()
  // A complete Wikipedia-sized metadata scan fits without retaining the
  // source bodies. Bound this cache independently of the full-row LRU.
  private readonly headerCache = new Map<string, DocumentHeader>()
  private static readonly HEADER_CACHE_LIMIT = 65_536
  private static readonly DOCUMENT_CACHE_LIMIT = 1000
  private static readonly DOCUMENT_CACHE_BYTES = 64 * 1024 * 1024
  private readonly documentWeights = new Map<string, number>()
  private documentBytes = 0
  private static readonly VECTOR_CACHE_BYTES = Math.max(1, Math.min(Number(process.env.KB_VECTOR_CACHE_BYTES) || 1024 ** 3, 96 * 1024 ** 3))
  private static readonly VECTOR_CACHE_LIMIT = Number(process.env.KB_VECTOR_CACHE_LIMIT ?? 400_000)
  private documentCacheDataVersion: number | undefined

  private readonly path: string
  private readonly backgroundCheckpoint?: WalCheckpoint
  private ended = false

  constructor(path: string) {
    if (path && path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      // SQLite derives WAL and journal permissions from the database. Create
      // it privately even when the operator selects a shared parent directory.
      try { closeSync(openSync(path, 'wx', 0o600)) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    this.path = path
    this.reader = new LexicalReader(path)
    this.db = new DatabaseSync(path)
    try {
      this.initialize()
      this.research = new ResearchJournalStore(this.db)
      this.citationWords = new CitationWordStore(this.db)
      if (path && path !== ':memory:') this.backgroundCheckpoint = new WalCheckpoint(path)
    } catch (error) {
      this.reader.close()
      this.db.close()
      throw error
    }
  }

  private initialize(): void {
    this.db.exec('PRAGMA busy_timeout = 5000')
    // Check existing contents before WAL changes, schema migrations or cleanup.
    // Preserve the original database for the operator when validation fails.
    const row = this.db.prepare('PRAGMA quick_check').get()
    if (row?.quick_check !== 'ok') throw new Error('SQLite quick_check failed. Preserve this database and restore a verified backup or run an offline integrity check.')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = OFF')
    // Keep write amplification and SSD churn bounded: checkpoint in larger
    // batches instead of every ~4 MB of WAL pages.
    this.db.exec('PRAGMA wal_autocheckpoint = 0')
    this.db.exec('PRAGMA journal_size_limit = 268435456')
    this.db.exec('PRAGMA temp_store = MEMORY')
    // Abort long synchronous scans from inside SQLite itself. AbortSignal
    // timers cannot fire while DatabaseSync blocks the JS event loop, so the
    // non-deterministic row guard checks the absolute deadline during VM
    // execution and raises before a short-CJK LIKE scan can run unbounded.
    this.db.function('knowledge_before_deadline', (deadline, _rowKey) => {
      if (typeof deadline === 'number' && Date.now() >= deadline) {
        throw new Error('knowledge search deadline exceeded')
      }
      return 1
    })
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chunk (
        chunk_id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        base_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        text TEXT NOT NULL,
        search_text TEXT NOT NULL,
        heading TEXT,
        context TEXT,
        embedding BLOB,
        embedding_model TEXT,
        embedding_text_hash TEXT,
        fts_rowid INTEGER
      );
      -- SQLite otherwise favors the equally selective-looking base key.
      -- That scans the whole base for every missing document at publication.
      CREATE INDEX IF NOT EXISTS chunk_doc_scope_idx ON chunk(doc_id, base_id);
      DROP INDEX IF EXISTS chunk_doc_idx;
      CREATE INDEX IF NOT EXISTS chunk_base_idx ON chunk(base_id);
      -- A fully embedded corpus has no rows here. Polling must not read the
      -- vector BLOBs or rescan the text of every passage.
      CREATE INDEX IF NOT EXISTS chunk_unembedded_idx ON chunk(base_id, doc_id) WHERE embedding IS NULL;
      -- Whole-document metadata (JSON payload) kept beside its chunks. The
      -- domain JSON unit used to own these rows and rewrote the whole unit on
      -- every put; one indexed row per document keeps imports O(n).
      CREATE TABLE IF NOT EXISTS document (
        id TEXT PRIMARY KEY,
        base_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS document_base_idx ON document(base_id);
      CREATE INDEX IF NOT EXISTS document_header_idx ON document(id, ${DOCUMENT_HEADER_SQL});
      -- Import dedupe must not list/parse every document payload per file.
      -- Expression indexes keep a 50k-document import at O(log n).
      CREATE INDEX IF NOT EXISTS document_source_hash_idx
        ON document(base_id, json_extract(payload, '$.sourceHash'));
      CREATE INDEX IF NOT EXISTS document_file_source_path_idx
        ON document(base_id, json_extract(payload, '$.sourceType'), json_extract(payload, '$.sourcePath'));
      CREATE INDEX IF NOT EXISTS document_content_hash_idx
        ON document(base_id, json_extract(payload, '$.contentHash'));
      CREATE INDEX IF NOT EXISTS document_folder_file_idx
        ON document(base_id, json_extract(payload, '$.sourceType'), json_extract(payload, '$.fileName'),
                    json_extract(payload, '$.parentDirectoryId'));
      CREATE INDEX IF NOT EXISTS document_withheld_graph_idx ON document(base_id) WHERE ${withheldGraphRow};
      CREATE INDEX IF NOT EXISTS document_graph_drive_idx ON document(base_id, ${graphDriveKey}) WHERE ${managedGraphRow};
      CREATE INDEX IF NOT EXISTS document_created_order_idx ON document(base_id, created_at);
      CREATE INDEX IF NOT EXISTS document_parent_idx ON document(base_id, json_extract(payload, '$.parentDirectoryId'));
      DROP INDEX IF EXISTS document_file_name_idx;
      -- The pipeline polls this projection. Keep full document text out of
      -- the aggregate even when the working set exceeds the payload cache.
      CREATE INDEX IF NOT EXISTS document_interrupted_idx ON document(base_id)
        WHERE json_extract(payload, '$.incomplete') = 1;
      CREATE INDEX IF NOT EXISTS document_progress_idx
        ON document(base_id, json_extract(payload, '$.chunkCount'), json_extract(payload, '$.sourceType'));
    `)
    this.db.exec('CREATE TABLE IF NOT EXISTS chunk_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    this.db.exec('CREATE TABLE IF NOT EXISTS usage_event (user_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0)')
    this.db.exec('CREATE INDEX IF NOT EXISTS usage_event_user ON usage_event(user_id, at)')
    this.db.exec('CREATE INDEX IF NOT EXISTS usage_event_kind_at ON usage_event(kind, at)')
    this.db.exec('CREATE TABLE IF NOT EXISTS notification (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0)')
    this.db.exec('CREATE TABLE IF NOT EXISTS managed_user (user_id TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0, storage_limit_bytes INTEGER, updated_at INTEGER NOT NULL)')
    this.db.exec('CREATE TABLE IF NOT EXISTS auth_event (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL)')
    this.db.exec('CREATE INDEX IF NOT EXISTS auth_event_at ON auth_event(at DESC)')
    this.db.exec('CREATE INDEX IF NOT EXISTS notification_user ON notification(user_id, at)')
    this.migrateEmbeddingHashColumn()
    installChunkFts(this.db)
    this.migrateEvidenceColumns()
    this.migrateFromBundleLayout()
    installPassageCounts(this.db)
    this.repairInvalidEmbeddings()
  }

  /** NULL is the single missing-vector representation for coverage, reuse
   * and width checks. The partial indexes stay empty on healthy stores, so
   * restart can resume repair without scanning every passage again. */
  private repairInvalidEmbeddings(): void {
    const invalid = "embedding IS NOT NULL AND (typeof(embedding) <> 'blob' OR length(embedding) = 0 OR length(embedding) % 4 <> 0)"
    for (const table of ['chunk', 'document_generation_chunk']) {
      const index = `${table}_invalid_embedding_idx`
      this.db.exec(`CREATE INDEX IF NOT EXISTS ${index} ON ${table}(chunk_id) WHERE ${invalid}`)
      const metadata = table === 'chunk' ? '' : ", chunk_json = json_remove(chunk_json, '$.embedding', '$.embeddingModel')"
      const clear = this.db.prepare(`UPDATE ${table} SET embedding = NULL, embedding_model = NULL, embedding_text_hash = NULL${metadata}
        WHERE rowid IN (SELECT rowid FROM ${table} INDEXED BY ${index} WHERE ${invalid} LIMIT 256)`)
      while (Number(clear.run().changes)) this.checkpoint()
    }
  }

  private migrateEvidenceColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(chunk)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'heading_separator')) this.db.exec('ALTER TABLE chunk ADD COLUMN heading_separator TEXT')
    if (!columns.some(column => column.name === 'source_spans')) this.db.exec('ALTER TABLE chunk ADD COLUMN source_spans TEXT')
    if (!columns.some(column => column.name === 'processing_revision')) this.db.exec('ALTER TABLE chunk ADD COLUMN processing_revision TEXT')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS document_generation_stage (
        doc_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, revision TEXT NOT NULL, next_document TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS document_generation_chunk (
        doc_id TEXT NOT NULL, chunk_id TEXT NOT NULL, chunk_json TEXT NOT NULL,
        embedding_text_hash TEXT, embedding_model TEXT, embedding BLOB,
        PRIMARY KEY (doc_id, chunk_id)
      );
      CREATE INDEX IF NOT EXISTS generation_emb_width_idx ON document_generation_chunk(embedding_model) WHERE embedding IS NOT NULL;
      CREATE INDEX IF NOT EXISTS generation_embedding_hash ON document_generation_chunk(embedding_text_hash, embedding_model);
      CREATE TABLE IF NOT EXISTS document_generation_commit (
        doc_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, previous_created_at INTEGER NOT NULL, next_document TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS generation_header_idx ON document_generation_commit(doc_id, ${PENDING_HEADER_SQL}, previous_created_at);
    `)
  }

  recordResearch(runId: string, userId: string | null, at: number): void {
    this.research.recordResearch(runId, userId, at)
  }

  researchJob(id: string) { return this.research.researchJob(id) }

  researchByStop(digest: string) { return this.research.researchByStop(digest) }

  bindResearchStop(id: string, digest: string) { this.research.bindResearchStop(id, digest) }

  admitResearchJob(job: Pick<ResearchJournalEntry, 'id' | 'owner' | 'fingerprint' | 'deadline' | 'stopDigest'>, payload: string, now: number, decision: 'confirm' | 'decline'): boolean {
    return this.research.admitResearchJob(job, payload, now, decision)
  }

  researchTotals() { return this.research.researchTotals() }

  researchRuns(userId: string, before?: string) { return this.research.researchRuns(userId, before) }

  recordResearchCall(id: string, call: ResearchCall) { this.research.recordResearchCall(id, call) }

  saveResearchJob(id: string, payload: string, now: number, finish?: ResearchOutcome, reservedSteps?: number): boolean {
    return this.research.saveResearchJob(id, payload, now, finish, reservedSteps)
  }

  pruneResearchJobs(now: number) { this.research.pruneResearchJobs(now) }

  researchUsage() { return this.research.researchUsage() }

  /** Record one metered request for admin usage reporting. */
  recordUsage(userId: string, kind: string, tokens: number, ms: number): void {
    try {
      this.db.prepare('INSERT INTO usage_event(user_id, kind, at, tokens, ms) VALUES (?, ?, ?, ?, ?)')
        .run(userId, kind, Date.now(), Math.max(0, Math.trunc(tokens)), Math.max(0, Math.trunc(ms)))
    } catch {
      // Metering must never break a request.
    }
  }

  /** Aggregated usage per user and kind (admin only). */
  usageSummary(): Array<{ userId: string; kind: string; count: number; tokens: number; totalMs: number; lastAt: number }> {
    return this.db.prepare(`SELECT user_id AS userId, kind, COUNT(*) AS count, SUM(tokens) AS tokens,
      SUM(ms) AS totalMs, MAX(at) AS lastAt FROM usage_event GROUP BY user_id, kind ORDER BY lastAt DESC`).all() as Array<{ userId: string; kind: string; count: number; tokens: number; totalMs: number; lastAt: number }>
  }

  /**
   * Daily search totals for the last `days` UTC calendar days (admin only).
   * Buckets are zero-filled so a chart never skips a day with no traffic; the
   * cutoff is the start of the oldest included UTC day, not a rolling 24h
   * window. Only `search` events count (the metered kind used by the overview).
   */
  usageTimeseries(days = 30): UsageTimeseriesPoint[] {
    const span = Math.max(1, Math.min(366, Math.trunc(days)))
    const dayMs = 24 * 60 * 60 * 1000
    const todayStart = Math.floor(Date.now() / dayMs) * dayMs
    const start = todayStart - (span - 1) * dayMs
    const rows = this.db.prepare(`SELECT date(at / 1000, 'unixepoch') AS date,
      COUNT(*) AS searches, COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(ms), 0) AS totalMs
      FROM usage_event WHERE kind = 'search' AND at >= ?
      GROUP BY date(at / 1000, 'unixepoch') ORDER BY date ASC`).all(start) as unknown as UsageTimeseriesPoint[]
    const byDate = new Map(rows.map(row => [row.date, row]))
    const buckets: UsageTimeseriesPoint[] = []
    for (let index = 0; index < span; index += 1) {
      const date = new Date(start + index * dayMs).toISOString().slice(0, 10)
      buckets.push(byDate.get(date) ?? { date, searches: 0, tokens: 0, totalMs: 0 })
    }
    return buckets
  }

  // SQLite can hold integers that node:sqlite cannot decode as JS numbers.
  // Keep legacy rows readable and editable without removing their ceiling.
  private static readonly accountControls = `SELECT user_id, disabled,
    min(storage_limit_bytes, ${Number.MAX_SAFE_INTEGER}) AS storage_limit_bytes FROM managed_user`

  managedUser(userId: string): { userId: string; disabled: boolean; storageLimitBytes?: number } | undefined {
    const row = this.db.prepare(ChunkDatabase.accountControls + ' WHERE user_id = ?').get(userId) as
      | { user_id: string; disabled: number; storage_limit_bytes: number | null }
      | undefined
    if (row === undefined) return undefined
    return {
      userId: row.user_id,
      disabled: row.disabled !== 0,
      ...(row.storage_limit_bytes === null ? {} : { storageLimitBytes: row.storage_limit_bytes }),
    }
  }

  listManagedUsers(): Array<{ userId: string; disabled: boolean; storageLimitBytes?: number }> {
    const rows = this.db.prepare(ChunkDatabase.accountControls + ' ORDER BY user_id').all() as Array<{
      user_id: string
      disabled: number
      storage_limit_bytes: number | null
    }>
    return rows.map(row => ({
      userId: row.user_id,
      disabled: row.disabled !== 0,
      ...(row.storage_limit_bytes === null ? {} : { storageLimitBytes: row.storage_limit_bytes }),
    }))
  }

  setManagedUser(userId: string, controls: { disabled?: boolean; storageLimitBytes?: number | null }): void {
    const existing = this.managedUser(userId)
    const disabled = controls.disabled ?? existing?.disabled ?? false
    const limit = controls.storageLimitBytes === undefined ? existing?.storageLimitBytes ?? null : controls.storageLimitBytes
    const normalizedLimit = storageLimitBytes(limit)
    this.db.prepare(
      'INSERT INTO managed_user (user_id, disabled, storage_limit_bytes, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET disabled = excluded.disabled, storage_limit_bytes = excluded.storage_limit_bytes, updated_at = excluded.updated_at',
    ).run(userId, disabled ? 1 : 0, normalizedLimit, Date.now())
  }

  recordAuthEvent(event: { userId: string; kind: string; ok: boolean; detail: string; at: number }): void {
    this.db.prepare('INSERT INTO auth_event(user_id, kind, ok, detail, at) VALUES (?, ?, ?, ?, ?)')
      .run(event.userId, event.kind, event.ok ? 1 : 0, event.detail, event.at)
  }

  listAuthEvents(limit = 100): Array<{ userId: string; kind: string; ok: boolean; detail: string; at: number }> {
    return (this.db.prepare('SELECT user_id AS userId, kind, ok, detail, at FROM auth_event ORDER BY at DESC, id DESC LIMIT ?')
      .all(Math.max(1, Math.min(1_000, limit))) as Array<{ userId: string; kind: string; ok: number; detail: string; at: number }>)
      .map(row => ({ ...row, ok: row.ok === 1 }))
  }

  addNotification(notification: { id: string; userId: string; kind: string; title: string; body: string; at: number }): void {
    this.db.prepare('INSERT OR REPLACE INTO notification(id, user_id, kind, title, body, at, read) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(notification.id, notification.userId, notification.kind, notification.title, notification.body, notification.at)
  }

  listNotifications(userId: string, limit = 50): Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: boolean }> {
    return (this.db.prepare('SELECT id, user_id AS userId, kind, title, body, at, read FROM notification WHERE user_id = ? ORDER BY at DESC LIMIT ?')
      .all(userId, Math.max(1, Math.min(200, limit))) as Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: number }>)
      .map(row => ({ ...row, read: row.read === 1 }))
  }

  markNotificationRead(id: string, userId: string): void {
    this.db.prepare('UPDATE notification SET read = 1 WHERE id = ? AND user_id = ?').run(id, userId)
  }

  private readMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value
  }

  private writeMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO chunk_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /**
   * Schema evolution for the `embedding_text_hash` dedup column: add it to a
   * store created by an older version, then backfill the hash of every stored
   * vector from its `search_text` (the exact text the embedding model saw, so
   * the hash is authoritative for reuse). Idempotent — a fresh store already
   * has the column and nothing to backfill. The index is created here, AFTER
   * the column exists: on an old store the column does not exist when the
   * constructor's CREATE TABLE runs, and a CREATE INDEX on a missing column
   * would fail the whole open.
   */
  private migrateEmbeddingHashColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(chunk)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'embedding_text_hash')) {
      this.db.exec('ALTER TABLE chunk ADD COLUMN embedding_text_hash TEXT')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS chunk_emb_width_idx ON chunk(embedding_model) WHERE embedding IS NOT NULL')
    this.db.exec('CREATE INDEX IF NOT EXISTS chunk_emb_hash_idx ON chunk(embedding_text_hash, embedding_model)')
    // On a current store this partial index is empty. A completed batch removes
    // its own entries, so reopening after an interruption resumes without a rescan.
    this.db.exec('CREATE INDEX IF NOT EXISTS chunk_missing_emb_hash_idx ON chunk(chunk_id) WHERE embedding IS NOT NULL AND embedding_text_hash IS NULL')
    const missing = this.db.prepare('SELECT chunk_id FROM chunk INDEXED BY chunk_missing_emb_hash_idx WHERE embedding IS NOT NULL AND embedding_text_hash IS NULL ORDER BY chunk_id LIMIT 256')
    const source = this.db.prepare('SELECT search_text FROM chunk WHERE chunk_id = ?')
    const update = this.db.prepare('UPDATE chunk SET embedding_text_hash = ? WHERE chunk_id = ?')
    while (missing.get()) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const keys = missing.all() as Array<{ chunk_id: string }>
        for (const { chunk_id } of keys) {
          const row = source.get(chunk_id) as { search_text: string }
          update.run(hashEmbeddingText(row.search_text), chunk_id)
        }
        this.db.exec('COMMIT')
      } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
      this.checkpoint()
    }
  }

  /** Retire each legacy bundle in the transaction that publishes its rows.
   * Only keys are batched. SQLite yields one JSON passage at a time, including
   * for a large document. Older, already-published documents stay authoritative. */
  private migrateFromBundleLayout(): void {
    const legacy = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chunk_bundles'")
    if (!legacy.get()) return
    const insert = this.db.prepare(INSERT_CHUNK)
    const current = this.db.prepare('SELECT 1 FROM chunk WHERE doc_id = ? LIMIT 1')
    for (;;) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        // Another opener can finish the last batch between write transactions.
        if (!legacy.get()) { this.db.exec('COMMIT'); return }
        const batch = this.db.prepare('SELECT doc_id, base_id FROM chunk_bundles ORDER BY doc_id LIMIT 16').all() as Array<{ doc_id: string; base_id: string }>
        if (!batch.length) { this.db.exec('DROP TABLE chunk_bundles; COMMIT'); return }
        const kind = this.db.prepare('SELECT json_type(chunks_json) AS kind FROM chunk_bundles WHERE doc_id = ?')
        const entries = this.db.prepare('SELECT j.value FROM chunk_bundles b, json_each(b.chunks_json) AS j WHERE b.doc_id = ?')
        const retire = this.db.prepare('DELETE FROM chunk_bundles WHERE doc_id = ?')
        for (const { doc_id, base_id } of batch) {
          if (!current.get(doc_id)) {
            if (kind.get(doc_id)?.kind !== 'array') throw new Error('Invalid legacy document bundle')
            for (const row of entries.iterate(doc_id)) {
              const chunk = JSON.parse(String(row.value)) as KnowledgeChunk
              if (chunk.docId !== doc_id || chunk.baseId !== base_id) throw new Error('Legacy passage does not belong to its document')
              writeChunk(insert, chunk)
            }
          }
          retire.run(doc_id)
        }
        this.db.exec('COMMIT')
      } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
      this.checkpoint()
    }
  }

  get size(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM chunk').get() as { c: number }).c
  }

  listChunks(baseId: string): KnowledgeChunk[] {
    const rows = this.db.prepare(`SELECT ${CHUNK_COLUMNS} FROM chunk WHERE base_id = ? ORDER BY doc_id, idx`).all(baseId) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  getChunk(id: string, includeEmbeddings = true): KnowledgeChunk | undefined {
    const row = this.db.prepare(
      `SELECT ${includeEmbeddings ? CHUNK_COLUMNS : CHUNK_COLUMNS.replace(', embedding,', ', NULL AS embedding,')} FROM chunk WHERE chunk_id = ?`,
    ).get(id) as unknown as ChunkRow | undefined
    return row === undefined ? undefined : rowToChunk(row)
  }

  chunkIndexBounds(docId: string): { first: number; last: number } | undefined {
    // Two covering-index seeks keep large documents off the context hot path.
    const row = this.db.prepare(`SELECT
      (SELECT idx FROM chunk WHERE doc_id = ? ORDER BY idx LIMIT 1) AS first,
      (SELECT idx FROM chunk WHERE doc_id = ? ORDER BY idx DESC LIMIT 1) AS last`).get(docId, docId)
    return row?.first == null ? undefined : { first: Number(row.first), last: Number(row.last) }
  }

  *precedingChunkTexts(docId: string, index: number): Iterable<string> {
    const query = this.db.prepare('SELECT text FROM chunk WHERE doc_id = ? AND idx < ? ORDER BY idx')
    for (const row of query.iterate(docId, index)) yield String(row.text)
  }

  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings = true): KnowledgeChunk[] {
    const columns = includeEmbeddings ? CHUNK_COLUMNS
      : CHUNK_COLUMNS.replace(', embedding,', ', NULL AS embedding,')
    const sql = `SELECT ${columns} FROM chunk WHERE doc_id = ? ORDER BY idx`
    const rows = limit !== undefined
      ? this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(docId, limit, offset ?? 0)
      : this.db.prepare(sql).all(docId)
    return (rows as unknown as ChunkRow[]).map(rowToChunk)
  }

  /** Chunks of one document whose index falls in `[fromIdx, toIdx]` — the
   *  sibling context around a search hit, fetched with one bounded SQL query. */
  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings = true): KnowledgeChunk[] {
    const rows = this.db.prepare(
      `SELECT ${includeEmbeddings ? CHUNK_COLUMNS : CHUNK_COLUMNS.replace(', embedding,', ', NULL AS embedding,')} FROM chunk WHERE doc_id = ? AND idx >= ? AND idx <= ? ORDER BY idx`,
    ).all(docId, fromIdx, toIdx) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  /** Fetch several already-merged document ranges in one SQL statement. */
  listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[]): KnowledgeChunk[] {
    if (ranges.length === 0) return []
    const clauses = ranges.map(() => '(doc_id = ? AND idx >= ? AND idx <= ?)').join(' OR ')
    const params = ranges.flatMap(range => [range.docId, Math.trunc(range.fromIdx), Math.trunc(range.toIdx)])
    const rows = this.db.prepare(
      `SELECT ${CHUNK_COLUMNS} FROM chunk WHERE ${clauses} ORDER BY doc_id, idx`,
    ).all(...params) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  /** Actual chunk count per document, for reconciling stale document metadata. */
  chunkCountsByDoc(baseIds: readonly string[]): Map<string, number> {
    const scope = [...baseIds]
    if (scope.length === 0) return new Map()
    const placeholders = scope.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT doc_id, COUNT(*) AS c FROM chunk WHERE base_id IN (${placeholders}) GROUP BY doc_id`).all(...scope) as Array<{ doc_id: string; c: number }>
    return new Map(rows.map(row => [row.doc_id, row.c]))
  }

  // ── document metadata rows ────────────────────────────────────────────────
  // The whole KnowledgeDocument is the payload: every optional field must
  // survive a write/reopen unchanged, so mapping columns per field would only
  // duplicate the schema and lose forward-compatible fields on round-trip.

  /** Drop the payload cache when another connection has committed. */
  private syncDocumentCache(): void {
    const version = this.readPragmaInt('data_version')
    if (this.documentCacheDataVersion === version) return
    this.documentCache.clear()
    this.documentWeights.clear()
    this.documentBytes = 0
    this.headerCache.clear()
    this.documentCacheDataVersion = version
  }

  private runDocumentUpsert(doc: KnowledgeDocument): void {
    this.documentUpsertStatement ??= this.db.prepare(
      `INSERT INTO document (id, base_id, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         base_id = excluded.base_id, payload = excluded.payload,
         created_at = excluded.created_at, updated_at = excluded.updated_at`,
    )
    this.documentUpsertStatement.run(
      doc.id,
      doc.baseId,
      JSON.stringify(doc),
      Math.trunc(doc.createdAt),
      Math.trunc(doc.updatedAt ?? doc.createdAt),
    )
  }

  /** Publish one document row with any accompanying recovery changes. */
  putDocumentRow(doc: KnowledgeDocument, acknowledge = false, candidate?: KnowledgeDocument | null): void {
    this.syncDocumentCache()
    if (acknowledge || candidate !== undefined) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (acknowledge) {
          const pending = this.pendingDocumentHeader(doc.id)
          if (!pending || pending.document.baseId !== doc.baseId || pending.previousCreatedAt !== doc.createdAt
            || pending.document.processing?.revision !== doc.processing?.revision) throw new Error('stale_document_generation')
          this.acknowledgeDocumentGeneration(doc.id)
        }
        this.runDocumentUpsert(doc)
        if (candidate === null) this.clearStagedRows(doc.id)
        else if (candidate) {
          validateRebuildTarget(doc, candidate)
          this.stageDocumentGenerationRows(candidate, [])
        }
        this.db.exec('COMMIT')
      } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
    } else this.runDocumentUpsert(doc)
    this.cacheDocument(doc)
  }

  private forgetCachedDocument(id: string): void {
    this.documentBytes -= this.documentWeights.get(id) ?? 0
    this.documentWeights.delete(id)
    this.documentCache.delete(id)
  }

  private cacheDocument(doc: KnowledgeDocument): void {
    this.headerCache.delete(doc.id)
    this.forgetCachedDocument(doc.id)
    const { rawText, ...metadata } = doc
    // Budget UTF-16 characters and metadata separately. Huge sources remain
    // readable without evicting a whole working set for a single read.
    const weight = 512 + 2 * ((rawText?.length ?? 0) + JSON.stringify(metadata).length)
    if (weight > ChunkDatabase.DOCUMENT_CACHE_BYTES / 4) return
    this.documentCache.set(doc.id, doc)
    this.documentWeights.set(doc.id, weight)
    this.documentBytes += weight
    while (this.documentCache.size > ChunkDatabase.DOCUMENT_CACHE_LIMIT || this.documentBytes > ChunkDatabase.DOCUMENT_CACHE_BYTES) {
      const oldest = this.documentCache.keys().next().value
      if (oldest === undefined) break
      this.forgetCachedDocument(oldest)
    }
  }

  /** Read one document row by id (payload decoded from JSON). */
  getDocumentRow(id: string): KnowledgeDocument | undefined {
    this.syncDocumentCache()
    const cached = this.documentCache.get(id)
    if (cached !== undefined) {
      this.documentCache.delete(id)
      this.documentCache.set(id, cached)
      return cached
    }
    const row = this.db.prepare('SELECT payload FROM document WHERE id = ?').get(id) as { payload?: string } | undefined
    if (row?.payload === undefined) return undefined
    const doc = JSON.parse(row.payload) as KnowledgeDocument
    this.cacheDocument(doc)
    return doc
  }

  /**
   * Ordered metadata rows, optionally scoped to one base. `created_at` is the
   * document's own creation timestamp (stable across generations); `rowid`
   * breaks millisecond ties by insertion order, which is what the old domain
   * JSON object iteration produced (parent directory rows precede children
   * created by the same scan).
   */
  listDocumentRows(baseId?: string): KnowledgeDocument[] {
    this.syncDocumentCache()
    const ids = (baseId === undefined
      ? this.db.prepare('SELECT id FROM document ORDER BY created_at, rowid').all()
      : this.db.prepare('SELECT id FROM document WHERE base_id = ? ORDER BY created_at, rowid').all(baseId)) as Array<{ id: string }>
    // The result snapshot owns its references. Fill it separately so LRU
    // eviction and oversized rows can never make a listing omit documents.
    const snapshot = new Map<string, KnowledgeDocument>()
    const missing: string[] = []
    for (const { id } of ids) {
      const cached = this.documentCache.get(id)
      if (cached) snapshot.set(id, cached)
      else missing.push(id)
    }
    for (let start = 0; start < missing.length; start += DOCUMENT_CACHE_BATCH) {
      const batch = missing.slice(start, start + DOCUMENT_CACHE_BATCH)
      const placeholders = batch.map(() => '?').join(',')
      const rows = this.db.prepare(`SELECT id, payload FROM document WHERE id IN (${placeholders})`)
        .iterate(...batch) as Iterable<{ id: string; payload: string }>
      for (const row of rows) {
        const doc = JSON.parse(row.payload) as KnowledgeDocument
        snapshot.set(row.id, doc)
        this.cacheDocument(doc)
      }
    }
    const documents: KnowledgeDocument[] = []
    for (const row of ids) {
      const doc = snapshot.get(row.id)
      if (doc) documents.push(doc)
    }
    return documents
  }

  headerGeneration(): string {
    const remote = (this.db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version
    const local = (this.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
    return `${remote}/${local}`
  }

  childDocumentIds(baseId: string, parentId: string): string[] {
    return (this.db.prepare("SELECT id FROM document WHERE base_id=? AND json_extract(payload,'$.parentDirectoryId')=?")
      .all(baseId, parentId) as { id: string }[]).map(row => row.id)
  }

  hasWithheldGraphDocuments(baseId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM document WHERE base_id = ? AND ' + withheldGraphRow + ' LIMIT 1').get(baseId)
  }

  hasForeignDriveDocuments(baseId: string, driveId?: string): boolean {
    // Check the endpoints of the partial index. Empty or homogeneous bases
    // take at most two index seeks regardless of their document count.
    for (const direction of ['ASC', 'DESC']) {
      const row = this.db.prepare(`SELECT ${graphDriveKey} AS drive FROM document INDEXED BY document_graph_drive_idx
        WHERE base_id = ? AND (${managedGraphRow}) ORDER BY ${graphDriveKey} ${direction} LIMIT 1`).get(baseId)
      if (!row) return false
      if (!driveId || row.drive !== driveId) return true
    }
    return false
  }

  documentPageIds(baseId: string, offset: number, limit: number) {
    const total = this.db.prepare('SELECT count(*) AS n FROM document WHERE base_id = ?').get(baseId) as { n: number }
    const rows = this.db.prepare('SELECT id FROM document WHERE base_id = ? ORDER BY created_at, rowid LIMIT ? OFFSET ?')
      .all(baseId, limit, offset) as { id: string }[]
    return { totalItems: total.n, ids: rows.map(row => row.id) }
  }

  /** Advance the idle cursor in small batches using only the covering
   * header index. No full document bodies or vector blobs are fetched. */
  citationBatch(after: string): DocumentHeader[] {
    const rows = this.db.prepare(`SELECT ${DOCUMENT_HEADER_SQL} AS header FROM document
      INDEXED BY document_header_idx WHERE id > ? ORDER BY id LIMIT 256`).all(after)
    return rows.map(row => decodeHeader(String(row.header)))
  }

  citationSample(id: string, page: number): string {
    const row = this.db.prepare(`SELECT substr(text,1,1024) AS sample FROM chunk
      WHERE doc_id=? AND EXISTS (SELECT 1 FROM json_each(source_spans) AS s
      WHERE json_extract(s.value,'$.pageIndex')=?) LIMIT 1`).get(id, page)
    return String(row?.sample ?? '')
  }

  getDocumentHeaderRow(id: string): DocumentHeader | undefined {
    this.syncDocumentCache()
    const cached = this.headerCache.get(id)
    if (cached !== undefined) return cached
    const row = this.db.prepare(`SELECT ${DOCUMENT_HEADER_SQL} AS header FROM document INDEXED BY document_header_idx WHERE id = ?`)
      .get(id) as { header: string } | undefined
    if (row === undefined) return undefined
    const value = decodeHeader(row.header)
    this.headerCache.set(id, value)
    this.trimHeaderCache()
    return value
  }

  /** Same stable order as listDocumentRows. Cold scans read compact headers
   * from the covering index and leave large source text on disk. */
  listDocumentHeaders(baseId?: string, selected?: readonly string[]): DocumentHeader[] {
    this.syncDocumentCache()
    const ids = selected ? selected.map(id => ({ id })) : (baseId === undefined
      ? this.db.prepare('SELECT id FROM document ORDER BY created_at, rowid').all()
      : this.db.prepare('SELECT id FROM document WHERE base_id = ? ORDER BY created_at, rowid').all(baseId)) as Array<{ id: string }>
    const missing = ids.filter(row => !this.headerCache.has(row.id)).map(row => row.id)
    for (let start = 0; start < missing.length; start += DOCUMENT_CACHE_BATCH) {
      const batch = missing.slice(start, start + DOCUMENT_CACHE_BATCH)
      const query = this.db.prepare(`SELECT id, ${DOCUMENT_HEADER_SQL} AS header FROM document INDEXED BY document_header_idx WHERE id IN (${batch.map(() => '?').join(',')})`)
      for (const row of query.iterate(...batch) as Iterable<{ id: string; header: string }>) this.headerCache.set(row.id, decodeHeader(row.header))
    }
    const headers: DocumentHeader[] = []
    for (const { id } of ids) {
      const value = this.headerCache.get(id)
      if (value !== undefined) headers.push(value)
    }
    this.trimHeaderCache()
    return headers
  }

  private trimHeaderCache(): void {
    for (const id of this.headerCache.keys()) {
      if (this.headerCache.size <= ChunkDatabase.HEADER_CACHE_LIMIT) break
      this.headerCache.delete(id)
    }
  }

  vectorProgress(baseId: string, documentIds?: readonly string[]): { chunks: number; vectors: number } {
    let chunks = 0
    let absent = 0
    const count = (ids?: readonly string[]) => {
      const where = ' WHERE base_id = ?' + (ids ? ` AND doc_id IN (${ids.map(() => '?').join(',')})` : '')
      const args = [baseId, ...(ids ?? [])]
      const table = ids ? 'passage_count_doc' : 'passage_count_base'
      chunks += (this.db.prepare('SELECT coalesce(sum(n), 0) AS n FROM ' + table + where).get(...args) as { n: number }).n
      absent += (this.db.prepare('SELECT count(*) AS n FROM chunk INDEXED BY chunk_unembedded_idx' + where + ' AND embedding IS NULL').get(...args) as { n: number }).n
    }
    if (documentIds === undefined) count()
    else for (let i = 0; i < documentIds.length; i += 500) count(documentIds.slice(i, i + 500))
    return { chunks, vectors: chunks - absent }
  }

  chunklessFileIds(baseId: string): string[] {
    return (this.db.prepare(`SELECT id FROM document INDEXED BY document_progress_idx
      WHERE base_id = ? AND json_extract(payload, '$.chunkCount') = 0
      AND json_extract(payload, '$.sourceType') <> 'directory'
      UNION ALL SELECT id FROM document INDEXED BY document_interrupted_idx
      WHERE base_id = ? AND json_extract(payload, '$.incomplete') = 1
      AND json_extract(payload, '$.chunkCount') > 0`).all(baseId, baseId) as Array<{ id: string }>).map(row => row.id)
  }

  hasCandidates(baseId: string, filter?: RetrievalDocumentFilter): boolean {
    // Use the publication counters for document filters. Only individual
    // passage exclusions require a lookup against the chunk table.
    const where = docFilterSql(filter, 'doc_id')
    const table = filter?.excludeChunkIds?.length ? 'chunk' : where ? 'passage_count_doc' : 'passage_count_base'
    return !!this.db.prepare(`SELECT 1 FROM ${table} WHERE base_id = ?${where?.sql ?? ''} LIMIT 1`)
      .get(baseId, ...(where?.params ?? []))
  }

  documentProgress(baseId: string): { documents: number; chunks: number; chunkless: number } {
    return this.db.prepare(`SELECT count(*) AS documents,
        coalesce(sum(json_extract(payload, '$.chunkCount')), 0) AS chunks,
        count(*) FILTER (WHERE json_extract(payload, '$.chunkCount') = 0
                           AND json_extract(payload, '$.sourceType') <> 'directory') AS chunkless
      FROM document INDEXED BY document_progress_idx WHERE base_id = ?`).get(baseId) as {
        documents: number; chunks: number; chunkless: number
      }
  }

  documentIdBySourceHash(baseId: string, sourceHash: string): string | undefined {
    const row = this.db.prepare(
      `SELECT id FROM document WHERE base_id = ? AND json_extract(payload, '$.sourceHash') = ? LIMIT 1`,
    ).get(baseId, sourceHash) as { id?: string } | undefined
    return row?.id
  }

  documentIdsBySourcePath(baseId: string, path: string): string[] {
    const rows = this.db.prepare(`SELECT id FROM document WHERE base_id = ?
      AND json_extract(payload, '$.sourceType') = 'file' AND json_extract(payload, '$.sourcePath') = ? LIMIT 2`).all(baseId, path)
    return rows.map(row => String(row.id))
  }

  documentIdByContentHash(baseId: string, contentHash: string): string | undefined {
    const row = this.db.prepare(
      `SELECT id FROM document WHERE base_id = ? AND json_extract(payload, '$.contentHash') = ? LIMIT 1`,
    ).get(baseId, contentHash) as { id?: string } | undefined
    return row?.id
  }

  documentIdByFileName(baseId: string, fileName: string, parentDirectoryId?: string): string | undefined {
    const row = this.db.prepare(
      `SELECT id FROM document WHERE base_id = ? AND json_extract(payload, '$.sourceType') = 'file'
         AND json_extract(payload, '$.fileName') = ?
         AND json_extract(payload, '$.parentDirectoryId') IS ? LIMIT 1`,
    ).get(baseId, fileName, parentDirectoryId ?? null) as { id?: string } | undefined
    return row?.id
  }

  documentFileNames(baseId: string): string[] {
    const rows = this.db.prepare(
      `SELECT json_extract(payload, '$.fileName') AS fileName FROM document
         WHERE base_id = ? AND json_extract(payload, '$.sourceType') = 'file'`,
    ).all(baseId) as Array<{ fileName?: string }>
    return rows.map(row => row.fileName).filter((name): name is string => typeof name === 'string')
  }

  /** Delete one document row; true when the row existed. */
  deleteDocumentRow(id: string, includeIndex = false): boolean {
    this.syncDocumentCache()
    let deleted = false
    if (includeIndex) this.db.exec('BEGIN IMMEDIATE')
    try {
      const doc = includeIndex ? this.getDocumentHeaderRow(id) : undefined
      const base = doc?.baseId
      if (doc) {
        const staged = this.stagedDocumentHeaders(id).find(row => row.baseId === base && row.createdAt === doc.createdAt)
        const pending = this.pendingDocumentHeader(id)
        const committed = pending?.previousCreatedAt === doc.createdAt && pending.document.baseId === base ? pending.document : undefined
        const paths = [...new Set([doc.rawFilePath, staged?.rawFilePath, committed?.rawFilePath].filter(path => path !== undefined))]
        this.writeMeta('remove-document:' + id, JSON.stringify({ baseId: base, paths }))
      }
      deleted = Number(this.db.prepare('DELETE FROM document WHERE id = ?').run(id).changes) > 0
      if (includeIndex) {
        // A retry may find orphaned passages after an earlier metadata-only delete.
        const removed = typeof base === 'string'
          ? this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? AND base_id = ?').run(id, base)
          : this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ?').run(id)
        for (const table of ['document_generation_commit', 'document_generation_stage', 'document_generation_chunk']) {
          this.db.prepare(`DELETE FROM ${table} WHERE doc_id = ?`).run(id)
        }
        this.db.exec('COMMIT')
        if (removed.changes) this.removeCachedDocumentVectors(id, base)
      }
    } catch (error) {
      if (includeIndex && this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    this.forgetCachedDocument(id)
    this.headerCache.delete(id)
    return deleted
  }

  /** Remove a bounded group of rows together with their recovery records.
   * Check ownership before touching a journal, even for stale ID lists. */
  deleteDocumentRows(baseId: string, ids: readonly string[]): void {
    this.syncDocumentCache()
    const remove = this.db.prepare('DELETE FROM document WHERE id = ? AND base_id = ?')
    const journals = ['document_generation_commit', 'document_generation_stage', 'document_generation_chunk']
      .map(table => this.db.prepare(`DELETE FROM ${table} WHERE doc_id = ?`))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of ids) {
        if (remove.run(id, baseId).changes) for (const journal of journals) journal.run(id)
      }
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
    for (const id of ids) {
      this.forgetCachedDocument(id)
      this.headerCache.delete(id)
    }
  }

  /** One base's document ids without decoding their JSON payloads (base delete). */
  documentIdsByBase(baseId: string): string[] {
    const rows = this.db.prepare('SELECT id FROM document WHERE base_id = ? ORDER BY rowid').all(baseId) as Array<{ id: string }>
    return rows.map(row => row.id)
  }

  storageIdentity(): string {
    if (this.readMeta('storage-identity') === undefined) this.db.exec("INSERT OR IGNORE INTO chunk_meta(key,value) VALUES('storage-identity',lower(hex(randomblob(16))))")
    const value = this.readMeta('storage-identity')
    if (!value || !/^[0-9a-f]{32}$/.test(value)) throw new Error('Invalid knowledge database identity')
    return value
  }

  /** Compact inventory of all published and staged SQLite base scopes. */
  storedBaseIds(): string[] {
    return (this.db.prepare(`SELECT DISTINCT base_id FROM document UNION SELECT base_id FROM passage_count_base
      UNION SELECT base_id FROM document_generation_stage UNION SELECT base_id FROM document_generation_commit`)
      .all() as Array<{ base_id: string }>).map(row => row.base_id)
  }

  documentRemovals(id?: string): Array<{ id: string; baseId: string; paths: string[] }> {
    const prefix = 'remove-document:'
    const rows = id === undefined
      ? this.db.prepare("SELECT key, value FROM chunk_meta WHERE key GLOB 'remove-document:*'").all()
      : this.db.prepare('SELECT key, value FROM chunk_meta WHERE key = ?').all(prefix + id)
    return rows.map(row => ({ ...JSON.parse(String(row.value)), id: String(row.key).slice(prefix.length) }))
  }

  forgetDocumentRemoval(id: string): void {
    this.db.prepare('DELETE FROM chunk_meta WHERE key = ?').run('remove-document:' + id)
  }

  baseRemovals(): string[] {
    const rows = this.db.prepare("SELECT key FROM chunk_meta WHERE key GLOB 'remove-base:*'").all() as Array<{ key: string }>
    return rows.map(row => row.key.slice('remove-base:'.length))
  }

  recordBaseRemoval(id: string): void { this.writeMeta('remove-base:' + id, '1') }
  forgetBaseRemoval(id: string): void { this.db.prepare('DELETE FROM chunk_meta WHERE key=?').run('remove-base:' + id) }

  clearBaseGenerations(baseId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id IN (SELECT doc_id FROM document_generation_stage WHERE base_id=?)').run(baseId)
      for (const table of ['document_generation_stage', 'document_generation_commit']) this.db.prepare(`DELETE FROM ${table} WHERE base_id=?`).run(baseId)
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
  }

  hasStoredContent(): boolean {
    return this.db.prepare('SELECT 1 WHERE EXISTS(SELECT 1 FROM document) OR EXISTS(SELECT 1 FROM chunk) OR EXISTS(SELECT 1 FROM document_generation_stage) OR EXISTS(SELECT 1 FROM document_generation_commit)').get() !== undefined
  }

  /** Total document rows, optionally scoped to one base. */
  countDocumentRows(baseId?: string): number {
    const row = baseId === undefined
      ? this.db.prepare('SELECT COUNT(*) AS c FROM document').get()
      : this.db.prepare('SELECT COUNT(*) AS c FROM document WHERE base_id = ?').get(baseId)
    return Number((row as { c: number }).c)
  }

  /**
   * One-time bulk copy from the legacy storage-domain unit. Batched commits
   * keep the WAL bounded while moving a 50k-document library, and the
   * idempotent upsert makes an interrupted migration resumable.
   *
   * @returns the number of rows written by this call.
   */
  insertDocumentRows(documents: readonly KnowledgeDocument[], batchSize = DOCUMENT_MIGRATION_BATCH, missingOnly = false): number {
    if (documents.length === 0) return 0
    this.syncDocumentCache()
    const size = Math.max(1, Math.trunc(batchSize))
    let inserted = 0
    for (let start = 0; start < documents.length; start += size) {
      let batch = documents.slice(start, start + size)
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (missingOnly) {
          const exists = this.db.prepare('SELECT 1 FROM document WHERE id = ?')
          batch = batch.filter(doc => !exists.get(doc.id))
        }
        for (const doc of batch) this.runDocumentUpsert(doc)
        this.db.exec('COMMIT')
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK')
        throw error
      }
      // Only cache rows whose transaction committed.
      for (const doc of batch) this.cacheDocument(doc)
      inserted += batch.length
    }
    return inserted
  }

  legacyChunksMigrated(): boolean {
    return this.readMeta('legacy-unit-chunks-migrated') === '1'
  }

  markLegacyChunksMigrated(): void {
    this.writeMeta('legacy-unit-chunks-migrated', '1')
  }

  /** True once the legacy domain-json documents were copied into this store. */
  documentsMigrated(): boolean {
    return this.readMeta('documents-migrated') === '1'
  }

  markDocumentsMigrated(expected: readonly string[] = []): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const exists = this.db.prepare('SELECT 1 FROM document WHERE id = ?')
      for (const id of expected) if (!exists.get(id)) throw new Error('Legacy document copy is incomplete')
      this.writeMeta('documents-migrated', '1')
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
  }

  putChunks(chunks: KnowledgeChunk[]): void {
    if (chunks.length === 0) return
    const scopes = chunkScopes(chunks)
    // Scoped to the doc's own base: doc ids are UUIDs (globally unique in
    // practice), but an un-scoped delete would silently wipe another base's
    // rows if that invariant ever broke.
    const deleteOld = this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? AND base_id = ?')
    const insert = this.db.prepare(INSERT_CHUNK)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const [baseId, ids] of scopes) for (const docId of ids) deleteOld.run(docId, baseId)
      for (const chunk of chunks) writeChunk(insert, chunk)
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    const { baseId, docId } = chunks[0]
    if (scopes.size === 1 && scopes.get(baseId)!.size === 1) this.replaceCachedVectors(baseId, docId, chunks)
    else for (const id of scopes.keys()) this.forgetVectors(id)
  }

  /**
   * Incrementally persist a batch of chunks WITHOUT clearing the document's
   * other rows (unlike {@link putChunks}, which replaces the whole bundle).
   * This is the crash-recovery write path: `ingestDocument` embeds in batches
   * and lands each batch here, so a crash mid-embedding leaves every completed
   * batch in the store. On restart the recovery pass re-runs the embed with
   * hash reuse (decision A4) and only the missing batches hit the API.
   *
   * `ON CONFLICT(chunk_id) DO UPDATE` (not REPLACE) keeps the rowid stable, so
   * the external-content FTS trigger chain stays consistent.
   */
  putChunkBatch(chunks: KnowledgeChunk[]): void {
    if (chunks.length === 0) return
    const upsert = this.db.prepare(
      `${INSERT_CHUNK}
       ON CONFLICT(chunk_id) DO UPDATE SET
         doc_id = excluded.doc_id, base_id = excluded.base_id, idx = excluded.idx,
         text = excluded.text, search_text = excluded.search_text, heading = excluded.heading, heading_separator = excluded.heading_separator,
         context = excluded.context, embedding = excluded.embedding,
         embedding_model = excluded.embedding_model, embedding_text_hash = excluded.embedding_text_hash,
         source_spans = excluded.source_spans, processing_revision = excluded.processing_revision`,
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const chunk of chunks) writeChunk(upsert, chunk)
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    // The legacy batch API may move a chunk ID across documents or bases.
    // Generation publication uses the incremental per-document path instead.
    this.forgetVectors()
  }

  /** Durable candidate batches remain invisible to both retrieval lanes. */
  stageDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], attempt?: string): void {
    const [error] = this.stageDocumentGenerations([{ doc, chunks, attempt }])
    if (error) throw error
  }

  stageDocumentGenerations(entries: readonly { doc: KnowledgeDocument; chunks: KnowledgeChunk[]; attempt?: string }[]): Array<Error | undefined> {
    if (!entries.length) return []
    const errors: Array<Error | undefined> = []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const { doc, chunks, attempt } of entries) {
        this.db.exec('SAVEPOINT checkpoint_item')
        try {
          this.stageDocumentGenerationRows(doc, chunks, attempt)
          this.db.exec('RELEASE checkpoint_item'); errors.push(undefined)
        } catch (error) {
          this.db.exec('ROLLBACK TO checkpoint_item'); this.db.exec('RELEASE checkpoint_item')
          errors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
    return errors
  }

  private stageDocumentGenerationRows(doc: KnowledgeDocument, chunks: KnowledgeChunk[], attempt?: string): void {
    validateDocumentGeneration(doc, chunks)
    // The checkpoint key is internal. The original processing revision stays
    // in next_document and on each chunk. A retry can use the same document
    // revision with different boundaries or a different encoder.
    const revision = JSON.stringify([doc.baseId, doc.createdAt, doc.processing?.revision ?? doc.updatedAt, attempt])
    const previous = this.db.prepare('SELECT revision FROM document_generation_stage WHERE doc_id = ?').get(doc.id) as { revision: string } | undefined
    if (attempt === undefined || previous?.revision !== revision) {
      this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id = ?').run(doc.id)
    }
    this.db.prepare(`INSERT INTO document_generation_stage(doc_id, base_id, revision, next_document) VALUES (?, ?, ?, ?)
      ON CONFLICT(doc_id) DO UPDATE SET base_id = excluded.base_id, revision = excluded.revision, next_document = excluded.next_document
      WHERE base_id IS NOT excluded.base_id OR revision IS NOT excluded.revision OR next_document IS NOT excluded.next_document`)
      .run(doc.id, doc.baseId, revision, JSON.stringify(doc))
    const insert = this.db.prepare(`INSERT INTO document_generation_chunk(doc_id, chunk_id, chunk_json, embedding_text_hash, embedding_model, embedding)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id, chunk_id) DO UPDATE SET chunk_json = excluded.chunk_json,
      embedding_text_hash = excluded.embedding_text_hash, embedding_model = excluded.embedding_model, embedding = excluded.embedding
      WHERE chunk_json IS NOT excluded.chunk_json OR embedding_text_hash IS NOT excluded.embedding_text_hash
        OR embedding_model IS NOT excluded.embedding_model OR embedding IS NOT excluded.embedding`)
    for (const chunk of chunks) {
      // The vector already has a compact binary column. Avoid serializing it
      // a second time as ~20 KB of decimal JSON for every 1024-D checkpoint.
      const { embedding, embeddingModel, ...metadata } = chunk
      const model = embedding?.length ? embeddingModel : undefined
      insert.run(doc.id, chunk.id, JSON.stringify({ ...metadata, embeddingModel: model }),
        embedding?.length ? hashEmbeddingText(searchTextOf(chunk)) : null,
        model ?? null, embedding?.length ? encodeEmbedding(embedding) : null)
    }
  }

  stagedDocument(docId: string): KnowledgeDocument | undefined {
    const row = this.db.prepare('SELECT next_document FROM document_generation_stage WHERE doc_id = ?').get(docId) as { next_document: string } | undefined
    return row ? JSON.parse(row.next_document) as KnowledgeDocument : undefined
  }

  getStagedDocumentGeneration(docId: string): StagedDocumentGeneration | undefined {
    const document = this.stagedDocument(docId)
    if (!document) return undefined
    const rows = this.db.prepare('SELECT chunk_json, embedding FROM document_generation_chunk WHERE doc_id = ?').all(docId) as Array<{ chunk_json: string; embedding: Buffer | null }>
    const chunks = rows.map(row => {
      const chunk = JSON.parse(row.chunk_json) as KnowledgeChunk
      const embedding = chunk.embedding ?? decodeEmbedding(row.embedding)
      return embedding === undefined ? chunk : { ...chunk, embedding }
    }).sort((a, b) => a.index - b.index)
    // Reject ambiguous old checkpoints instead of guessing which row is current.
    validateDocumentGeneration(document, chunks)
    return { document, chunks }
  }

  /** Replace the live generation and its recovery record in ONE transaction. */
  publishDocumentGeneration(
    doc: KnowledgeDocument,
    chunks: KnowledgeChunk[],
    previousCreatedAt: number,
    document?: KnowledgeDocument,
    replaceId?: string,
  ): void {
    validateDocumentGeneration(doc, chunks, true)
    if (document !== undefined) this.syncDocumentCache()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (replaceId !== undefined) {
        if (replaceId === doc.id || !document || this.db.prepare('SELECT 1 FROM document WHERE id = ?').get(doc.id)
          || !this.db.prepare('DELETE FROM document WHERE id = ? AND base_id = ?').run(replaceId, doc.baseId).changes) {
          throw new Error('document_changed_during_replacement')
        }
        this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? AND base_id = ?').run(replaceId, doc.baseId)
        this.db.prepare('DELETE FROM document_generation_commit WHERE doc_id = ?').run(replaceId)
        this.clearStagedRows(replaceId)
      }
      this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? AND base_id = ?').run(doc.id, doc.baseId)
      const insert = this.db.prepare(INSERT_CHUNK)
      for (const chunk of chunks) writeChunk(insert, chunk)
      this.db.prepare(`INSERT INTO document_generation_commit(doc_id, base_id, previous_created_at, next_document) VALUES (?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET base_id = excluded.base_id, previous_created_at = excluded.previous_created_at, next_document = excluded.next_document`)
        .run(doc.id, doc.baseId, previousCreatedAt, JSON.stringify(doc))
      this.clearStagedRows(doc.id)
      // The document row commits with its chunks when provided: a crash can no
      // longer leave a "ready" document whose passages were never published.
      if (document !== undefined) this.runDocumentUpsert(document)
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
    // Cache only after COMMIT. A failed transaction must keep the old row.
    if (document !== undefined) this.cacheDocument(document)
    if (replaceId !== undefined) {
      this.headerCache.delete(replaceId)
      this.forgetCachedDocument(replaceId)
      this.replaceCachedVectors(doc.baseId, replaceId, [])
    }
    this.replaceCachedVectors(doc.baseId, doc.id, chunks)
  }

  pendingDocumentGenerations(): PendingDocumentGeneration[] {
    const rows = this.db.prepare('SELECT next_document, previous_created_at FROM document_generation_commit').all() as Array<{ next_document: string; previous_created_at: number }>
    return rows.map(row => ({ document: JSON.parse(row.next_document) as KnowledgeDocument, previousCreatedAt: row.previous_created_at }))
  }

  stagedDocumentHeaders(id?: string): StagedHeader[] {
    const query = "SELECT doc_id AS id, base_id AS baseId, json_extract(next_document,'$.createdAt') AS createdAt, "
      + "json_extract(next_document,'$.rawFilePath') AS raw, json_extract(next_document,'$.processing.revision') AS revision FROM document_generation_stage"
    const rows = id === undefined ? this.db.prepare(query).all() : this.db.prepare(query + ' WHERE doc_id=?').all(id)
    return rows.map(row => ({ id: String(row.id), baseId: String(row.baseId), createdAt: Number(row.createdAt),
      ...(typeof row.raw === 'string' ? { rawFilePath: row.raw } : {}), ...(typeof row.revision === 'string' ? { revision: row.revision } : {}) }))
  }

  hasGenerationJournal(): boolean {
    return !!this.db.prepare('SELECT 1 WHERE EXISTS(SELECT 1 FROM document_generation_commit) OR EXISTS(SELECT 1 FROM document_generation_stage)').get()
  }

  discardPublishedGeneration(doc: KnowledgeDocument): void {
    // Reused IDs must not let an old journal delete a newer incarnation's rows.
    if (doc.processing?.revision !== undefined) {
      this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? AND base_id = ? AND processing_revision = ?')
        .run(doc.id, doc.baseId, doc.processing.revision)
      this.forgetVectors(doc.baseId)
    } else {
      // Legacy (revisionless) generations: their chunks carry no
      // processing_revision. Discarding the journal without them strands
      // searchable chunks under a newer incarnation of the same id, so sweep
      // the revisionless rows for this doc/base too. (An ambiguous
      // revisionless in-flight generation for the same doc is recoverable:
      // its publish re-inserts and the count reconciliation marks gaps.)
      this.db.prepare('DELETE FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? AND base_id = ? AND processing_revision IS NULL')
        .run(doc.id, doc.baseId)
      this.forgetVectors(doc.baseId)
    }
    this.discardDocumentGenerations(doc.id)
  }

  pendingDocumentHeader(docId: string): { document: DocumentHeader; previousCreatedAt: number } | undefined {
    const row = this.db.prepare(`SELECT ${PENDING_HEADER_SQL} AS header, previous_created_at FROM document_generation_commit INDEXED BY generation_header_idx WHERE doc_id = ?`)
      .get(docId) as { header: string; previous_created_at: number } | undefined
    return row && { document: decodeHeader(row.header), previousCreatedAt: row.previous_created_at }
  }

  pendingDocumentHeaders(baseId?: string, ids?: readonly string[]): Map<string, { document: DocumentHeader; previousCreatedAt: number }> {
    const sql = `SELECT ${PENDING_HEADER_SQL} AS header, previous_created_at FROM document_generation_commit INDEXED BY generation_header_idx`
    const rows = ids ? ids.length ? this.db.prepare(sql + ' WHERE doc_id IN (' + ids.map(() => '?').join(',') + ')').all(...ids) : []
      : baseId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql + ' WHERE base_id = ?').all(baseId)
    return new Map(rows.map(row => {
      const document = decodeHeader(String(row.header))
      return [document.id, { document, previousCreatedAt: Number(row.previous_created_at) }]
    }))
  }

  pendingDocumentGeneration(docId: string): PendingDocumentGeneration | undefined {
    const row = this.db.prepare('SELECT next_document, previous_created_at FROM document_generation_commit WHERE doc_id = ?').get(docId) as { next_document: string; previous_created_at: number } | undefined
    return row === undefined ? undefined : { document: JSON.parse(row.next_document) as KnowledgeDocument, previousCreatedAt: row.previous_created_at }
  }

  acknowledgeDocumentGeneration(docId: string): void {
    this.db.prepare('DELETE FROM document_generation_commit WHERE doc_id = ?').run(docId)
  }

  private clearStagedRows(docId: string): void {
    this.db.prepare('DELETE FROM document_generation_stage WHERE doc_id = ?').run(docId)
    this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id = ?').run(docId)
  }

  discardDocumentGenerations(docId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM document_generation_commit WHERE doc_id = ?').run(docId)
      this.clearStagedRows(docId)
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
  }

  discardStagedDocumentGeneration(docId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.clearStagedRows(docId)
      this.db.exec('COMMIT')
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
  }

  /**
   * Keep the snapshot in SQLite. A live MAX(rowid) bound alone is unsafe:
   * a replacement can reuse the highest rowids while this sweep yields.
   * Open a WAL reader only when we need to yield, and match rowid, chunk ID
   * and revision on the writer. Memory databases have no second connection.
   */
  private async sweepChunks(where: string, keys: string[], invalidate: (partial: boolean) => void): Promise<void> {
    // Until the first yield no other publication can interleave on the writer.
    const initial = this.db.prepare(`DELETE FROM chunk WHERE rowid IN
      (SELECT rowid FROM chunk WHERE ${where} LIMIT ?)`)
    let started = Date.now()
    for (;;) {
      const { changes } = initial.run(...keys, DELETE_BATCH_SIZE)
      if (changes) invalidate(changes === DELETE_BATCH_SIZE)
      if (changes < DELETE_BATCH_SIZE) return
      if (this.path && this.path !== ':memory:' && Date.now() - started >= DELETE_YIELD_BUDGET_MS) break
    }

    const snapshot = new DatabaseSync(this.path, { readOnly: true })
    try {
      // The cursor steps through the scope index in (base_id, rowid) order.
      // NOT INDEXED makes SQLite probe the writer by rowid even for a doc
      // spanning multiple bases, without re-scanning the scope for each page.
      const cursor = snapshot.prepare(`SELECT rowid AS position, chunk_id AS id, processing_revision AS revision FROM chunk
        WHERE ${where} ORDER BY base_id, rowid`).iterate(...keys)
      // json_quote gives legacy NULL revisions a comparable value distinct from any string.
      const remove = this.db.prepare(`DELETE FROM chunk NOT INDEXED WHERE ${where} AND (rowid, chunk_id, json_quote(processing_revision)) IN
        (SELECT json_extract(value, '$.position'), json_extract(value, '$.id'), json_quote(json_extract(value, '$.revision')) FROM json_each(?))`)
      const batch: unknown[] = []
      for (const row of cursor) {
        // The first step opens the snapshot before other work can run.
        if (!batch.length && Date.now() - started >= DELETE_YIELD_BUDGET_MS) {
          await new Promise<void>(resolve => setImmediate(resolve))
          started = Date.now()
        }
        batch.push(row)
        if (batch.length === DELETE_BATCH_SIZE) {
          if (remove.run(...keys, JSON.stringify(batch)).changes) invalidate(true)
          batch.length = 0
        }
      }
      if (batch.length && remove.run(...keys, JSON.stringify(batch)).changes) invalidate(true)
    } finally {
      snapshot.close()
    }
  }

  async deleteChunks(docId: string, baseId?: string): Promise<void> {
    const where = baseId !== undefined ? 'doc_id = ? AND base_id = ?' : 'doc_id = ?'
    const keys = baseId !== undefined ? [docId, baseId] : [docId]
    await this.sweepChunks(where, keys, partial => {
      // During a yield a reader can cache both old rows and a surviving revision.
      if (partial) this.forgetVectors(baseId)
      else this.removeCachedDocumentVectors(docId, baseId)
    })
  }

  async deleteChunksByBase(baseId: string): Promise<void> {
    await this.sweepChunks('base_id = ?', [baseId], () => this.forgetVectors(baseId))
  }

  /**
   * Return space a large delete freed back to the OS (Cherry's
   * `KnowledgeIndexStore.reclaimSpace` + driver thresholds). Best-effort:
   * - Checkpoint first — cheap, and folds the delete's committed frees into
   *   the main file so `freelist_count` reflects them.
   * - VACUUM only when the freelist is a large share of the file AND a
   *   meaningful byte count; below either bound it just truncates the WAL.
   * - The external-content FTS only TOMBSTONES its trigram rows on delete (via
   *   the chunk delete trigger); the dead segment blobs linger in the shadow
   *   table, which VACUUM cannot reclaim on its own. 'optimize' merges and
   *   drops them, gated behind the same threshold so a small delete never pays
   *   the whole-index segment merge.
   * - VACUUM rewrites into the WAL, so checkpoint again to release it.
   */
  reclaimSpace(): { vacuumed: boolean; reclaimedBytes: number } {
    // Best-effort by contract, and it runs AFTER the delete has already been
    // committed: a failing checkpoint, FTS optimize, or VACUUM (SQLITE_BUSY is
    // the realistic case — the constructor explicitly supports a second
    // connection on this file) must never surface as "the delete failed".
    try {
      return this.reclaimSpaceUnchecked()
    } catch (error) {
      console.warn(`dsh-knowledge: space reclamation failed after a delete: ${error instanceof Error ? error.message : String(error)}`)
      return { vacuumed: false, reclaimedBytes: 0 }
    }
  }

  private reclaimSpaceUnchecked(): { vacuumed: boolean; reclaimedBytes: number } {
    this.backgroundCheckpoint?.retire()
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const pageSize = this.readPragmaInt('page_size')
    const pageCount = this.readPragmaInt('page_count')
    const freelist = this.readPragmaInt('freelist_count')
    const ratio = pageCount > 0 ? freelist / pageCount : 0
    if (ratio < VACUUM_MIN_FREELIST_RATIO || freelist * pageSize < VACUUM_MIN_FREED_BYTES) {
      return { vacuumed: false, reclaimedBytes: 0 }
    }
    this.db.exec(`INSERT INTO chunk_fts(chunk_fts) VALUES('optimize')`)
    this.db.exec(`INSERT INTO chunk_words(chunk_words) VALUES('optimize')`)
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    this.db.exec('VACUUM')
    this.changedVectors()
    // VACUUM may renumber rowids used by an interrupted cache fill.
    for (const [id, cache] of this.vectorCache) if (!cache.complete) this.forgetVectors(id)
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const pageCountAfter = this.readPragmaInt('page_count')
    return { vacuumed: true, reclaimedBytes: Math.max(0, pageCount - pageCountAfter) * pageSize }
  }

  private readPragmaInt(pragma: keyof typeof integerPragmas): number {
    const value = this.db.prepare(integerPragmas[pragma]).get()?.[pragma]
    return typeof value === 'number' ? value : Number(value ?? 0)
  }

  /**
   * Library-wide vector reuse (Cherry's `listExistingEmbeddingHashes`, decision
   * A4): for each embedding-text hash already stored under `embeddingModel`,
   * return its vector. The caller embeds only the hashes missing from this
   * map, so a re-embed of unchanged chunk text reuses the stored vector instead
   * of re-spending the embedding API. Matching is (hash, embedding_model) —
   * two bases in one store may use different models, so a hash alone is not a
   * valid reuse key (vectors from another model are not comparable). Rows
   * without a vector (a failed/lexical-only import) never match.
   *
   * Batch size stays well under SQLite's bound-parameter limit (Cherry uses
   * 500 for the same reason).
   */
  listEmbeddingVectorsByHashes(hashes: readonly string[], embeddingModel: string): Map<string, number[]> {
    const vectors = new Map<string, number[]>()
    // Indexed point lookups stop at the first usable row even if an entire
    // library shares the same footer. Prefer published content over staging.
    const unique = [...new Set(hashes)]
    for (let i = 0; i < unique.length; i += EMBEDDING_HASH_QUERY_BATCH) {
      const wanted = unique.slice(i, i + EMBEDDING_HASH_QUERY_BATCH)
      const first = (table: string) => `(SELECT embedding FROM ${table} WHERE embedding_text_hash = wanted.hash AND embedding_model = ?
        AND length(embedding) > 0 AND length(embedding) % 4 = 0 LIMIT 1)`
      const rows = this.db.prepare(`WITH wanted(hash) AS (VALUES ${wanted.map(() => '(?)').join(',')})
        SELECT hash, coalesce(${first('chunk')}, ${first('document_generation_chunk')}) AS embedding FROM wanted`)
        .iterate(...wanted, embeddingModel, embeddingModel) as Iterable<{ hash: string; embedding: Buffer | null }>
      for (const row of rows) {
        const vector = decodeEmbedding(row.embedding)
        if (vector) vectors.set(row.hash, vector)
      }
    }
    return vectors
  }

  /** Relabel only a verified legacy encoder. Keep vector bytes unchanged.
   * Small atomic batches bound writer lock time and make an interrupted
   * upgrade idempotent, including its unpublished recovery checkpoints. */
  async migrateEncoderTag(previous: string, next: string): Promise<void> {
    if (previous === next) return
    for (const [table, staged] of [['chunk', false], ['document_generation_chunk', true]] as const) {
      const statement = this.db.prepare(`UPDATE ${table} SET embedding_model = ? ${staged ? ", chunk_json = json_set(chunk_json, '$.embeddingModel', ?)" : ''}
        WHERE rowid IN (SELECT rowid FROM ${table} WHERE embedding IS NOT NULL AND embedding_model = ? LIMIT 256)`)
      for (;;) {
        const result = staged ? statement.run(next, next, previous) : statement.run(next, previous)
        if (!Number(result.changes)) break
        this.forgetVectors()
        await yieldTurn()
      }
    }
  }

  embeddingWidthFor(model: string): number | undefined {
    for (const table of ['chunk', 'document_generation_chunk']) {
      const row = this.db.prepare(`SELECT length(embedding) / 4 AS width FROM ${table}
        WHERE embedding_model = ? AND embedding IS NOT NULL LIMIT 1`).get(model) as { width: number } | undefined
      if (row) return row.width
    }
    return undefined
  }

  /** Per-doc chunk presence + embedding coverage in one grouped pass (listDocuments). */
  docChunkStatus(baseId: string): { withChunks: Set<string>; missingEmbedding: Set<string> } {
    const rows = this.db.prepare(
      'SELECT doc_id, SUM(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END) AS missing FROM chunk WHERE base_id = ? GROUP BY doc_id',
    ).all(baseId) as Array<{ doc_id: string; missing: number }>
    const withChunks = new Set<string>()
    const missingEmbedding = new Set<string>()
    for (const row of rows) {
      withChunks.add(row.doc_id)
      if (row.missing > 0) missingEmbedding.add(row.doc_id)
    }
    return { withChunks, missingEmbedding }
  }

  /** Every document id that still has chunk rows, for orphan reconciliation:
   *  a delete that landed mid-embedding can leave batches behind whose document
   *  row is already gone, and those rows would keep matching the retrieval
   *  lanes (they scope by base, not by document existence) forever. */
  docIdsWithChunks(): Set<string> {
    const rows = this.db.prepare('SELECT DISTINCT doc_id FROM chunk').all() as Array<{ doc_id: string }>
    return new Set(rows.map(row => row.doc_id))
  }

  /** Scoped existence probe for targeted orphan reconciliation (indexed by
   *  chunk_doc_scope_idx) — avoids the full-corpus docIdsWithChunks scan. */
  hasChunks(docId: string): boolean {
    return this.db.prepare('SELECT 1 FROM chunk INDEXED BY chunk_doc_scope_idx WHERE doc_id = ? LIMIT 1').get(docId) !== undefined
  }

  /** A pipeline poll needs just one width. SQLite can read a BLOB length
   * without decoding its contents. An empty allowlist never means all rows. */
  firstEmbeddingDimension(baseId: string, documentIds?: readonly string[]): number | undefined {
    const index = documentIds ? 'chunk_doc_scope_idx' : 'chunk_base_idx'
    const select = `SELECT length(embedding) / 4 AS width FROM chunk INDEXED BY ${index} WHERE base_id = ? AND embedding IS NOT NULL`
    if (documentIds === undefined) {
      return (this.db.prepare(select + ' LIMIT 1').get(baseId) as { width: number } | undefined)?.width
    }
    for (let start = 0; start < documentIds.length; start += 500) {
      const ids = documentIds.slice(start, start + 500)
      const row = this.db.prepare(select + ` AND doc_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`)
        .get(baseId, ...ids) as { width: number } | undefined
      if (row !== undefined) return row.width
    }
    return undefined
  }

  /** Aggregate chunk stats for `stats()`: counts, embedding presence/dimensions, model tags. */
  chunkStats(baseIds: readonly string[], documentIds?: readonly string[]): {
    count: number
    embedded: boolean
    dimensions?: number
    embeddingModelCounts: Array<{ baseId: string; model: string; count: number }>
  } {
    const scope = [...baseIds]
    const placeholders = scope.map(() => '?').join(',')
    if (documentIds) {
      const embeddingModelCounts: Array<{ baseId: string; model: string; count: number }> = []
      let count = 0
      let dimensions: number | undefined
      const unique = [...new Set(documentIds)]
      for (let start = 0; scope.length > 0 && start < unique.length; start += 500) {
        const batch = unique.slice(start, start + 500)
        const rows = this.db.prepare(`SELECT base_id, embedding_model, length(embedding)/4 AS width, COUNT(*) AS c
          FROM chunk INDEXED BY chunk_doc_scope_idx WHERE base_id IN (${placeholders})
          AND doc_id IN (${batch.map(() => '?').join(',')}) GROUP BY base_id, embedding_model, width`)
          .all(...scope, ...batch) as Array<{ base_id: string; embedding_model: string | null; width: number | null; c: number }>
        for (const row of rows) {
          count += row.c
          if (row.width === null) continue
          dimensions ??= row.width
          embeddingModelCounts.push({ baseId: row.base_id, model: row.embedding_model ?? '', count: row.c })
        }
      }
      return { count, embedded: dimensions !== undefined, dimensions, embeddingModelCounts }
    }
    const count = scope.length > 0
      ? (this.db.prepare(`SELECT coalesce(sum(n), 0) AS c FROM passage_count_base WHERE base_id IN (${placeholders})`).get(...scope) as { c: number }).c
      : 0
    if (count === 0) return { count, embedded: false, embeddingModelCounts: [] }
    const modelRows = this.db.prepare(
      `SELECT base_id, COALESCE(embedding_model, '') AS embedding_model, COUNT(*) AS c FROM chunk WHERE embedding IS NOT NULL AND base_id IN (${placeholders}) GROUP BY base_id, embedding_model`,
    ).all(...scope) as Array<{ base_id: string; embedding_model: string; c: number }>
    const embedded = modelRows.length > 0
    // Read the stored width without transferring or expanding a vector.
    const dimensions = embedded ? (this.db.prepare(`SELECT nullif(length(embedding), 0) / 4 AS width FROM chunk
      WHERE base_id IN (${placeholders}) AND embedding IS NOT NULL LIMIT 1`).get(...scope)?.width as number | null | undefined) ?? undefined : undefined
    return {
      count,
      embedded,
      ...(dimensions !== undefined ? { dimensions } : {}),
      embeddingModelCounts: modelRows.map(row => ({ baseId: row.base_id, model: row.embedding_model, count: row.c })),
    }
  }

  /** Documents whose chunk rows are missing.
   *
   *  Document metadata keeps its own historical `chunkCount`, so it cannot be
   *  trusted after an index loss: ask SQLite which documents actually have no
   *  chunk rows. Directories are excluded because a directory container has no
   *  chunks by design.
   */
  documentsWithoutChunks(baseIds: readonly string[]): number {
    const scope = [...baseIds]
    if (scope.length === 0) return 0
    const placeholders = scope.map(() => '?').join(',')
    const row = this.db.prepare(
      `SELECT COUNT(*) AS c FROM document d
       WHERE d.base_id IN (${placeholders})
         AND json_extract(d.payload, '$.sourceType') <> 'directory'
         AND NOT EXISTS (SELECT 1 FROM chunk c WHERE c.doc_id = d.id)`,
    ).get(...scope) as { c: number }
    return row.c
  }

  // ── retrieval lanes ────────────────────────────────────────────────────────

  async lexical(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult> {
    try {
      return await executeLexical(this.db, this.reader, { query, baseIds, limit, filter, deadlineAt, signal })
    } catch (error) {
      signal?.throwIfAborted()
      // node:sqlite wraps exceptions raised by a user-defined function. Restore
      // the public timeout identity once the absolute clock confirms that the
      // row guard was responsible.
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
      }
      throw error
    }
  }

  async vector(embedding: readonly number[], baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult> {
    signal?.throwIfAborted()
    if (!baseIds.length || filter?.docIds?.length === 0) return { total: 0, hits: [] }
    const scan = { scope: new Set(baseIds), changed: false }
    const current = () => {
      signal?.throwIfAborted()
      throwIfDeadlineExpired(deadlineAt)
      return !scan.changed && !this.ended
    }
    this.vectorScans.add(scan)
    try {
      if (embedding.length <= MAX_DIMENSIONS && baseIds.some(id => this.vectorEntry(id).paged)) {
        await prepareVectorPages(this.db, current, () => this.checkpoint())
      }
      const version = this.readPragmaInt('data_version')
      const result = current() && await this.cachedVector(embedding, baseIds, limit, filter, deadlineAt, signal, scan, current)
      if (result && !scan.changed && this.readPragmaInt('data_version') === version) return result
    } catch (error) {
      // Running out of room for derived pages must not hide the source.
      if ((error as NodeJS.ErrnoException)?.code !== 'ERR_SQLITE_ERROR') throw error
    } finally { this.vectorScans.delete(scan) }
    // Missing pages or an overlapping edit. Recompute totals, scores
    // and returned rows together on the existing read-only snapshot worker.
    signal?.throwIfAborted()
    throwIfDeadlineExpired(deadlineAt)
    const doc = docFilterSql(filter, 'doc_id')
    const restrict = `base_id IN (SELECT value FROM json_each(?)) AND embedding IS NOT NULL${doc?.sql ?? ''} AND knowledge_before_deadline(?, rowid)`
    const params = [JSON.stringify(baseIds), ...(doc?.params ?? []), deadlineAt ?? Number.MAX_SAFE_INTEGER]
    const width = embedding.length * 4
    const known = filter?.encoder !== undefined
    const match = restrict + (known ? ' AND embedding_model = ? AND length(embedding) = ?' : '')
    if (known) params.push(filter!.encoder!, width)
    const ranked = `SELECT rowid AS rid, knowledge_vector_score(embedding) AS similarity FROM chunk
      WHERE ${match}${known ? '' : ' AND length(embedding) = ?'} ORDER BY similarity DESC, rid LIMIT ?`
    const answer = await this.reader.execute<ChunkRow & { similarity: number }>(this.db, {
      vector: Float32Array.from(embedding), deadline: deadlineAt,
      count: { sql: `SELECT count(*) AS c FROM chunk WHERE ${match}`, params },
      main: { sql: `SELECT ${CHUNK_COLUMNS}, similarity FROM (${ranked}) AS ranks
        JOIN chunk ON chunk.rowid = ranks.rid ORDER BY similarity DESC, rid`,
        params: [...params, ...(known ? [] : [width]), Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : -1] },
    }, signal)
    // The SQL lane scans every counted row in one pass. Report it once so
    // progress telemetry never understates work after a paged scan falls back.
    filter?.onVectorScan?.(answer.total)
    return { total: answer.total, hits: answer.rows.map(row => ({ ...rowToChunk(row), score: row.similarity })) }
  }

  private changedVectors(baseId?: string): void {
    for (const scan of this.vectorScans) if (!baseId || scan.scope.has(baseId)) scan.changed = true
  }

  private forgetVectors(baseId?: string): void {
    this.changedVectors(baseId)
    if (baseId !== undefined) this.vectorCache.delete(baseId)
    else this.vectorCache.clear()
  }

  private async cachedVector(embedding: readonly number[], baseIds: readonly string[], limit: number,
    filter: RetrievalDocumentFilter | undefined, deadlineAt: number | undefined, signal: AbortSignal | undefined,
    scan: { changed: boolean }, current: () => boolean): Promise<LaneResult | undefined> {
    signal?.throwIfAborted()
    throwIfDeadlineExpired(deadlineAt)
    if (!baseIds.length || filter?.docIds?.length === 0) return { total: 0, hits: [] }
    const scope = new Set(baseIds)
    const allowed = filter?.docIds === undefined ? undefined : new Set(filter.docIds)
    const excluded = new Set(filter?.excludeDocIds)
    const omitted = filter?.excludeChunkIds?.length ? new Set(filter.excludeChunkIds) : undefined
    const visible = (docId: string) => (!allowed || allowed.has(docId)) && !excluded.has(docId)
    const query = Float32Array.from(embedding)
    const queryNorm = magnitude(query)
    const top = new BestScores(limit)
    let total = 0
    let scanned = 0
    for (const baseId of scope) {
      const cache = this.vectorEntry(baseId)
      if (cache.paged) {
        let nextProgress = 65_536
        const count = await searchVectorPages(this.db, {
          base: baseId, expected: cache.count, query, norm: queryNorm, top, encoder: filter?.encoder, visible, omitted,
          current,
          progress: n => {
            if (n >= nextProgress) {
              filter?.onVectorScan?.(total + n)
              nextProgress += 65_536
            }
          },
        })
        if (count === undefined) return
        total += count
        continue
      }
      for await (const page of this.vectorPages(baseId, cache, deadlineAt, signal, scan)) {
        for (const [docId, doc] of page.documents) {
          if ((scanned++ & 255) === 0) {
            if (scanned > 1 && (scanned & 2047) === 1) await yieldTurn()
            if (scan.changed) return undefined
            signal?.throwIfAborted()
            throwIfDeadlineExpired(deadlineAt)
          }
          if (!visible(docId)) continue
          if (filter?.encoder === undefined) {
            total += doc.count
            if (omitted) for (const part of doc.widths.values()) for (const id of part.ids) if (omitted.has(id)) total--
          }
          const segment = doc.widths.get(query.length)
          if (!segment) continue
          for (let i = 0; i < segment.ids.length; i++) {
            if ((scanned++ & 255) === 0) {
              if (scanned > 1 && (scanned & 2047) === 1) await yieldTurn()
              if (scan.changed) return undefined
              signal?.throwIfAborted()
              throwIfDeadlineExpired(deadlineAt)
            }
            if (omitted?.has(segment.ids[i]!)) continue
            if (filter?.encoder !== undefined) {
              if (segment.models[i] !== filter.encoder) continue
              total++
            }
            const id = segment.ids[i]!
            if (filter?.onVectorScan && total && (total & 65535) === 0) filter.onVectorScan(total)
            top.offer(id, cosineFloat32(query, segment.vectors[i], queryNorm, segment.norms[i]))
          }
        }
      }
      if (scan.changed) return undefined
    }
    signal?.throwIfAborted()
    throwIfDeadlineExpired(deadlineAt)
    const hits: LaneHit[] = []
    for (const candidate of top.winners()) {
      const chunk = this.getChunk(candidate.id)
      if (chunk && scope.has(chunk.baseId) && visible(chunk.docId) && (filter?.encoder === undefined || chunk.embeddingModel === filter.encoder)) hits.push({ ...chunk, score: candidate.score })
    }
    return { total, hits }
  }

  private vectorEntry(baseId: string): VectorCache {
    const version = this.readPragmaInt('data_version')
    let cache = this.vectorCache.get(baseId)
    if (!cache || cache.version !== version) {
      const { vectors } = this.vectorProgress(baseId)
      cache = new VectorCache(version, vectors > ChunkDatabase.VECTOR_CACHE_LIMIT)
      if (cache.paged) cache.count = vectors
      if (!vectors) cache.complete = true
    }
    this.vectorCache.delete(baseId)
    this.vectorCache.set(baseId, cache)
    this.trimVectorCache()
    return cache
  }

  private trimVectorCache(): void {
    let bytes = 0
    for (const cache of this.vectorCache.values()) bytes += cache.bytes
    for (const [id, cache] of this.vectorCache) {
      if (bytes <= ChunkDatabase.VECTOR_CACHE_BYTES && this.vectorCache.size <= 128) break
      bytes -= cache.bytes
      this.vectorCache.delete(id)
    }
  }

  /** Never hold a SQLite cursor over a yield. A cancelled scan leaves a
   * resumable prefix. For a base larger than the byte budget, stream the tail
   * in bounded pages using the same scoring and one shared candidate heap. */
  private async *vectorPages(baseId: string, cache: VectorCache, deadlineAt?: number, signal?: AbortSignal, scan?: { changed: boolean }): AsyncGenerator<VectorCache> {
    if (cache.complete) { yield cache; return }
    const read = this.db.prepare(`SELECT rowid, chunk_id, doc_id, embedding_model, embedding
      FROM chunk INDEXED BY chunk_base_idx WHERE base_id = ? AND rowid > ? ORDER BY rowid LIMIT 256`)
    let current = cache
    for (;;) {
      if (scan?.changed) return
      signal?.throwIfAborted()
      throwIfDeadlineExpired(deadlineAt)
      // Other queries can advance the same prefix between pages.
      if (!current.overflow && !current.complete) {
        const rows = read.all(baseId, current.lastRow ?? Number.MIN_SAFE_INTEGER) as unknown as Array<{
          rowid: number; chunk_id: string; doc_id: string; embedding_model: string | null; embedding: Buffer | null
        }>
        for (const row of rows) {
          const vector = row.embedding && decodeEmbeddingFloat32(row.embedding)
          if (vector) current.append(row.doc_id, row.chunk_id, vector, row.embedding_model ?? undefined)
          current.lastRow = row.rowid
          if (current === cache && current.bytes >= ChunkDatabase.VECTOR_CACHE_BYTES * 0.98) { current.overflow = true; break }
        }
        if (!current.overflow && rows.length < 256) current.complete = true
        if (current === cache && this.vectorCache.get(baseId) === cache) this.trimVectorCache()
      }
      if (current.complete) { yield current; return }
      if (current.overflow || current !== cache) {
        yield current
        const next: VectorCache = new VectorCache(cache.version, false)
        next.lastRow = current.lastRow
        current = next
      }
      await yieldTurn()
    }
  }

  private removeCachedDocumentVectors(docId: string, baseId?: string): void {
    if (baseId !== undefined) return this.replaceCachedVectors(baseId, docId, [])
    this.changedVectors()
    for (const cachedId of this.vectorCache.keys()) this.replaceCachedVectors(cachedId, docId, [])
  }

  /** Every committed publication supplies the entire new document. Updating
   * one segment avoids scanning all unrelated vectors for each new chunk. */
  private replaceCachedVectors(baseId: string, docId: string, chunks: readonly KnowledgeChunk[]): void {
    this.changedVectors(baseId)
    const cache = this.vectorCache.get(baseId)
    if (!cache) return
    if (!cache.complete) { this.vectorCache.delete(baseId); return }
    cache.remove(docId)
    for (const chunk of chunks) {
      if (chunk.embedding?.length) cache.append(chunk.docId, chunk.id, Float32Array.from(chunk.embedding), chunk.embeddingModel)
    }
    if (cache.count > ChunkDatabase.VECTOR_CACHE_LIMIT) this.vectorCache.delete(baseId)
    this.trimVectorCache()
  }

  async waitForCheckpoint(): Promise<void> { await this.backgroundCheckpoint?.drain() }

  /** Periodic maintenance runs off the HTTP and inference dispatch thread.
   * A forced checkpoint still drains the WAL synchronously for shutdown. */
  checkpoint(force = false): void {
    try {
      if (force) {
        this.backgroundCheckpoint?.retire()
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return
      }
      if (this.ended || this.backgroundCheckpoint?.busy || !this.path || this.path === ':memory:') return
      if ((statSync(this.path + '-wal', { throwIfNoEntry: false })?.size ?? 0) < 64 * 1024 * 1024) return
      if (!this.backgroundCheckpoint) {
        // Startup schema migrations are synchronous and cannot yield to a
        // worker's exit listener between batches.
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return
      }
      const fallback = () => {
        if (this.ended) return
        console.warn('dsh-knowledge: background WAL checkpoint unavailable. Using the SQLite connection.')
        this.checkpoint(true)
      }
      try { void this.backgroundCheckpoint.run().catch(fallback) } catch { fallback() }
    } catch (error) {
      console.warn(`dsh-knowledge: WAL checkpoint failed: ` + (error instanceof Error ? error.message : String(error)))
    }
  }

  close(): void {
    this.ended = true
    void this.reader.close()
    this.checkpoint(true)
    this.db.close()
  }

  async closeAsync(): Promise<void> {
    this.ended = true
    await this.reader.close()
    await this.waitForCheckpoint()
    this.checkpoint(true)
    this.db.close()
  }
}

/**
 * One-time migration: move chunks out of the legacy JSON unit file into the
 * SQLite store. No-op when the file is absent.
 *
 * Resumable on purpose: the previous guard skipped the whole migration as soon
 * as the store held *any* row (`db.size > 0`), so a crash — or one bad record —
 * after the first document left the remaining documents stranded in the legacy
 * file forever, with a success-shaped return. Each document is now migrated
 * only when the store holds none of its chunks yet.
 *
 * @returns the number of documents migrated by this call.
 */
export async function migrateLegacyChunkFile(jsonPath: string, db: ChunkDatabase, log: (message: string) => void, bases?: ReadonlySet<string>): Promise<number> {
  if (db.legacyChunksMigrated()) return 0
  let raw: string
  try {
    raw = await readFile(jsonPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  const invalid = () => new Error('Invalid legacy knowledge file. Restore a readable copy before continuing migration.')
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  let document: unknown
  try { document = JSON.parse(raw) } catch { throw invalid() }
  if (!record(document) || !record(document.tables)) throw invalid()
  const { tables } = document
  if (!('chunks' in tables)) {
    // The current storage-domain unit deliberately omits the retired table.
    if (record(document.unit) && document.unit.name === 'knowledge' && document.unit.version === 0
      && record(tables.bases) && record(tables.documents)) return 0
    throw invalid()
  }
  if (!record(tables.chunks)) throw invalid()
  const byDoc = new Map<string, KnowledgeChunk[]>()
  const owners = new Map<string, string>()
  for (const [key, value] of Object.entries(tables.chunks)) {
    const bundled = Array.isArray(value)
    for (const row of bundled ? value : [value]) {
      if (!record(row) || typeof row.id !== 'string' || !row.id || typeof row.docId !== 'string' || !row.docId
        || typeof row.baseId !== 'string' || !row.baseId || typeof row.text !== 'string' || typeof row.index !== 'number'
        || !Number.isSafeInteger(row.index) || row.index < 0 || (bundled ? row.docId : row.id) !== key
        || (owners.has(row.id) && owners.get(row.id) !== row.docId)
        || (row.embedding != null && (!Array.isArray(row.embedding) || !row.embedding.every(Number.isFinite)))) throw invalid()
      const list = byDoc.get(row.docId)
      const chunk = row as unknown as KnowledgeChunk
      if (list) { if (list[0]!.baseId !== chunk.baseId) throw invalid(); list.push(chunk) }
      else byDoc.set(row.docId, [chunk])
      owners.set(row.id, row.docId)
    }
  }
  if (bases && [...byDoc.values()].some(rows => !bases.has(rows[0]!.baseId))) {
    throw new Error('Legacy chunk inventory does not match the domain metadata. Restore the matching files before migration.')
  }
  const authoritativeDocuments = db.documentsMigrated()
  const alreadyStored = db.docIdsWithChunks()
  let migrated = 0
  for (const [docId, list] of byDoc) {
    // Per-document guard: a previous run that stopped midway must resume the
    // documents it never reached, and must never re-add one it already did.
    if (alreadyStored.has(docId)) continue
    if (authoritativeDocuments) {
      const current = db.getDocumentHeaderRow(docId)
      if (!current || (current.chunkCount === 0 && current.incomplete === false)) continue
    }
    const byId = new Map<string, KnowledgeChunk>()
    for (const chunk of list) byId.set(chunk.id, chunk)
    db.putChunks([...byId.values()].sort((a, b) => a.index - b.index))
    migrated += 1
  }
  // After every document has committed, the retired unit has no further
  // authority. Deleting a document or publishing zero passages is permanent.
  db.markLegacyChunksMigrated()
  if (migrated > 0) log(`dsh-knowledge: migrated ${migrated} documents' chunks to the SQLite store`)
  return migrated
}
