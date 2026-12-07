/**
 * SQLite persistence for the knowledge service. One file holds base
 * metadata, documents (with their retained Markdown), chunks, the FTS5
 * lexical index, embeddings, SharePoint ACL snapshots, sessions and audit
 * entries. No other store exists.
 * @module dsh-knowledge/knowledge/store
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  BaseKind,
  BaseSource,
  BaseSummary,
  ChunkRecord,
  DocumentStatus,
  DocumentSummary,
  ServerStats,
} from '../shared/types.js'

export interface BaseRow {
  id: string
  name: string
  kind: BaseKind
  config: Record<string, unknown>
  source: BaseSource | null
  createdAt: number
  updatedAt: number
}

export interface DocumentRow {
  id: string
  baseId: string
  relPath: string
  title: string
  mime: string
  status: DocumentStatus
  error: string | null
  sha256: string
  revision: string
  pages: number
  chunkCount: number
  size: number
  mtime: number
  createdAt: number
  updatedAt: number
}

interface ChunkHitRow {
  chunk_id: string
  score: number
}

export interface StoredChunk extends ChunkRecord {
  title: string
  revision: string
}

export class Store {
  readonly db: DatabaseSync
  readonly rawDir: string

  constructor(file: string, rawDir: string) {
    mkdirSync(join(file, '..'), { recursive: true })
    mkdirSync(rawDir, { recursive: true })
    this.rawDir = rawDir
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    this.init()
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bases (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}', source TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY, base_id TEXT NOT NULL, rel_path TEXT NOT NULL,
        title TEXT NOT NULL, mime TEXT NOT NULL, status TEXT NOT NULL,
        error TEXT, sha256 TEXT NOT NULL DEFAULT '', revision TEXT NOT NULL DEFAULT '',
        pages INTEGER NOT NULL DEFAULT 0, chunk_count INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0, mtime INTEGER NOT NULL DEFAULT 0,
        markdown TEXT, markdown_sha TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(base_id, rel_path)
      );
      CREATE INDEX IF NOT EXISTS idx_documents_base ON documents(base_id);
      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL, base_id TEXT NOT NULL, idx INTEGER NOT NULL,
        text TEXT NOT NULL, heading TEXT NOT NULL DEFAULT '',
        page_start INTEGER, page_end INTEGER,
        char_start INTEGER NOT NULL, char_end INTEGER NOT NULL,
        tokens INTEGER NOT NULL, sha256 TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_base ON chunks(base_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(text, chunk_id UNINDEXED, tokenize = 'trigram');
      CREATE TABLE IF NOT EXISTS vectors (
        chunk_id TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS acl (
        document_id TEXT NOT NULL, kind TEXT NOT NULL, principal TEXT NOT NULL,
        permission TEXT NOT NULL, PRIMARY KEY(document_id, kind, principal)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        groups TEXT NOT NULL DEFAULT '[]', permissions TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
        actor TEXT, action TEXT NOT NULL, detail TEXT
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
  }

  close(): void {
    this.db.close()
  }

  // ── bases ───────────────────────────────────────────────────────────────

  listBases(): BaseSummary[] {
    const rows = this.db.prepare(`
      SELECT b.*, (SELECT COUNT(*) FROM documents d WHERE d.base_id = b.id) AS document_count,
             (SELECT COUNT(*) FROM chunks c WHERE c.base_id = b.id) AS chunk_count
      FROM bases b ORDER BY b.created_at ASC
    `).all() as Array<Record<string, unknown>>
    return rows.map(row => this.baseFromRow(row))
  }

  getBase(id: string): BaseRow | undefined {
    const row = this.db.prepare('SELECT * FROM bases WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.baseRow(row) : undefined
  }

  createBase(name: string, kind: BaseKind, source: BaseSource | null, config: Record<string, unknown> = {}): BaseRow {
    const id = newId('b')
    const now = Date.now()
    this.db.prepare(
      'INSERT INTO bases (id, name, kind, config, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, name, kind, JSON.stringify(config), source ? JSON.stringify(source) : null, now, now)
    return this.getBase(id)!
  }

  updateBase(id: string, patch: { name?: string; source?: BaseSource | null; config?: Record<string, unknown> }): BaseRow | undefined {
    const current = this.getBase(id)
    if (!current) return undefined
    const name = patch.name ?? current.name
    const source = patch.source === undefined ? current.source : patch.source
    const config = patch.config ?? current.config
    this.db.prepare('UPDATE bases SET name = ?, source = ?, config = ?, updated_at = ? WHERE id = ?')
      .run(name, source ? JSON.stringify(source) : null, JSON.stringify(config), Date.now(), id)
    return this.getBase(id)
  }

  deleteBase(id: string): boolean {
    const docs = this.db.prepare('SELECT id FROM documents WHERE base_id = ?').all(id) as Array<{ id: string }>
    for (const doc of docs) this.deleteDocument(doc.id)
    this.db.prepare('DELETE FROM bases WHERE id = ?').run(id)
    return true
  }

  // ── documents ───────────────────────────────────────────────────────────

  listDocuments(baseId: string): DocumentSummary[] {
    const rows = this.db.prepare(
      'SELECT * FROM documents WHERE base_id = ? ORDER BY title COLLATE NOCASE ASC',
    ).all(baseId) as Array<Record<string, unknown>>
    return rows.map(row => this.documentSummary(row))
  }

  getDocument(id: string): DocumentRow | undefined {
    const row = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.documentRow(row) : undefined
  }

  findDocument(baseId: string, relPath: string): DocumentRow | undefined {
    const row = this.db.prepare('SELECT * FROM documents WHERE base_id = ? AND rel_path = ?')
      .get(baseId, relPath) as Record<string, unknown> | undefined
    return row ? this.documentRow(row) : undefined
  }

  upsertDocument(input: {
    baseId: string
    relPath: string
    title: string
    mime: string
    sha256?: string
    size?: number
    mtime?: number
  }): DocumentRow {
    const existing = this.findDocument(input.baseId, input.relPath)
    const now = Date.now()
    if (existing) {
      this.db.prepare(`
        UPDATE documents SET title = ?, mime = ?, sha256 = COALESCE(?, sha256),
          size = COALESCE(?, size), mtime = COALESCE(?, mtime), updated_at = ? WHERE id = ?
      `).run(input.title, input.mime, input.sha256 ?? null, input.size ?? null, input.mtime ?? null, now, existing.id)
      return this.getDocument(existing.id)!
    }
    const id = newId('d')
    this.db.prepare(`
      INSERT INTO documents (id, base_id, rel_path, title, mime, status, sha256, size, mtime, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
    `).run(id, input.baseId, input.relPath, input.title, input.mime, input.sha256 ?? '', input.size ?? 0, input.mtime ?? 0, now, now)
    return this.getDocument(id)!
  }

  setDocumentStatus(id: string, status: DocumentStatus, error: string | null = null): void {
    this.db.prepare('UPDATE documents SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error, Date.now(), id)
  }

  /**
   * Store the parsed Markdown revision and replace its chunks atomically.
   * Chunks and vectors from the previous revision are removed first.
   */
  commitDocument(input: {
    documentId: string
    markdown: string
    revision: string
    pages: number
    sha256: string
    chunks: ChunkRecord[]
  }): void {
    this.db.exec('BEGIN')
    try {
      const previous = this.db.prepare('SELECT id FROM chunks WHERE document_id = ?')
        .all(input.documentId) as Array<{ id: string }>
      for (const chunk of previous) {
        this.db.prepare('DELETE FROM chunk_fts WHERE chunk_id = ?').run(chunk.id)
        this.db.prepare('DELETE FROM vectors WHERE chunk_id = ?').run(chunk.id)
      }
      this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(input.documentId)
      const insert = this.db.prepare(`
        INSERT INTO chunks (id, document_id, base_id, idx, text, heading, page_start, page_end, char_start, char_end, tokens, sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const fts = this.db.prepare('INSERT INTO chunk_fts (text, chunk_id) VALUES (?, ?)')
      for (const chunk of input.chunks) {
        insert.run(chunk.id, chunk.documentId, chunk.baseId, chunk.index, chunk.text, chunk.heading,
          chunk.pageStart, chunk.pageEnd, chunk.charStart, chunk.charEnd, chunk.tokens, chunk.sha256)
        fts.run(chunk.text, chunk.id)
      }
      const markdownSha = sha256Hex(input.markdown)
      this.db.prepare(`
        UPDATE documents SET status = 'ready', error = NULL, markdown = ?, markdown_sha = ?, revision = ?,
          pages = ?, chunk_count = ?, sha256 = ?, updated_at = ? WHERE id = ?
      `).run(input.markdown, markdownSha, input.revision, input.pages, input.chunks.length, input.sha256, Date.now(), input.documentId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getMarkdown(documentId: string): { markdown: string; sha256: string; revision: string } | undefined {
    const row = this.db.prepare('SELECT markdown, markdown_sha, revision FROM documents WHERE id = ?')
      .get(documentId) as { markdown: string | null; markdown_sha: string | null; revision: string } | undefined
    if (!row || row.markdown === null) return undefined
    return { markdown: row.markdown, sha256: row.markdown_sha ?? '', revision: row.revision }
  }

  deleteDocument(id: string): void {
    const chunks = this.db.prepare('SELECT id FROM chunks WHERE document_id = ?').all(id) as Array<{ id: string }>
    this.db.exec('BEGIN')
    try {
      for (const chunk of chunks) {
        this.db.prepare('DELETE FROM chunk_fts WHERE chunk_id = ?').run(chunk.id)
        this.db.prepare('DELETE FROM vectors WHERE chunk_id = ?').run(chunk.id)
      }
      this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(id)
      this.db.prepare('DELETE FROM acl WHERE document_id = ?').run(id)
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ── chunks & retrieval ──────────────────────────────────────────────────

  chunksForDocument(documentId: string): ChunkRecord[] {
    const rows = this.db.prepare('SELECT * FROM chunks WHERE document_id = ? ORDER BY idx ASC').all(documentId) as Array<Record<string, unknown>>
    return rows.map(row => this.chunkRow(row))
  }

  getChunk(chunkId: string): StoredChunk | undefined {
    const row = this.db.prepare(`
      SELECT c.*, d.title, d.revision FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ?
    `).get(chunkId) as Record<string, unknown> | undefined
    if (!row) return undefined
    return { ...this.chunkRow(row), title: String(row.title), revision: String(row.revision) }
  }

  /** Lexical (BM25) candidates, restricted to the given bases. */
  lexicalSearch(baseIds: string[], query: string, limit: number): Array<{ chunkId: string; score: number }> {
    if (!baseIds.length) return []
    const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(term => term.length >= 2) ?? []
    const match = terms
      .sort((a, b) => b.length - a.length)
      .slice(0, 12)
      .map(term => `"${term.replaceAll('"', '""')}"`)
      .join(' AND ')
    if (!match) return []
    const placeholders = baseIds.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT chunk_fts.chunk_id AS chunk_id, -bm25(chunk_fts) AS score
      FROM chunk_fts JOIN chunks ON chunks.id = chunk_fts.chunk_id
      WHERE chunk_fts MATCH ? AND chunks.base_id IN (${placeholders})
      ORDER BY bm25(chunk_fts) LIMIT ?
    `).all(match, ...baseIds, limit) as unknown as ChunkHitRow[]
    return rows.map(row => ({ chunkId: row.chunk_id, score: Number(row.score) }))
  }

  /** All embeddings for the given bases (for the in-memory vector lane). */
  vectorEntries(baseIds: string[]): Array<{ chunkId: string; dim: number; vector: Float32Array }> {
    if (!baseIds.length) return []
    const placeholders = baseIds.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT v.chunk_id AS chunk_id, v.dim AS dim, v.vec AS vec
      FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE c.base_id IN (${placeholders})
    `).all(...baseIds) as Array<{ chunk_id: string; dim: number; vec: Uint8Array }>
    return rows.map(row => ({ chunkId: row.chunk_id, dim: row.dim, vector: toFloat32(row.vec) }))
  }

  putVectors(entries: Array<{ chunkId: string; dim: number; vector: Float32Array }>): void {
    const insert = this.db.prepare('INSERT OR REPLACE INTO vectors (chunk_id, dim, vec) VALUES (?, ?, ?)')
    this.db.exec('BEGIN')
    try {
      for (const entry of entries) insert.run(entry.chunkId, entry.dim, toBytes(entry.vector))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  hasVectors(baseId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE c.base_id = ? LIMIT 1')
      .get(baseId)
    return row !== undefined
  }

  // ── access-control snapshots (SharePoint) ───────────────────────────────

  replaceAcl(documentId: string, entries: Array<{ kind: 'user' | 'group'; principal: string; permission: string }>): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM acl WHERE document_id = ?').run(documentId)
      const insert = this.db.prepare('INSERT OR REPLACE INTO acl (document_id, kind, principal, permission) VALUES (?, ?, ?, ?)')
      for (const entry of entries) insert.run(documentId, entry.kind, entry.principal, entry.permission)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  aclForDocument(documentId: string): Array<{ kind: 'user' | 'group'; principal: string; permission: string }> {
    return this.db.prepare('SELECT kind, principal, permission FROM acl WHERE document_id = ?')
      .all(documentId) as Array<{ kind: 'user' | 'group'; principal: string; permission: string }>
  }

  documentsWithAcl(baseId: string): string[] {
    return (this.db.prepare('SELECT DISTINCT acl.document_id AS id FROM acl JOIN documents d ON d.id = acl.document_id WHERE d.base_id = ?')
      .all(baseId) as Array<{ id: string }>).map(row => row.id)
  }

  // ── meta ────────────────────────────────────────────────────────────────

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  // ── sessions ────────────────────────────────────────────────────────────

  createSession(user: { id: string; name: string; kind: 'local' | 'ad'; groups: string[]; permissions: string[] }, ttlMs: number): string {
    const token = randomBytes(32).toString('base64url')
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO sessions (token, user_id, name, kind, groups, permissions, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(token, user.id, user.name, user.kind, JSON.stringify(user.groups), JSON.stringify(user.permissions), now, now + ttlMs)
    return token
  }

  getSession(token: string): { userId: string; name: string; kind: 'local' | 'ad'; groups: string[]; permissions: string[]; expiresAt: number } | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
      .get(token, Date.now()) as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      userId: String(row.user_id),
      name: String(row.name),
      kind: row.kind === 'ad' ? 'ad' : 'local',
      groups: parseJsonArray(row.groups),
      permissions: parseJsonArray(row.permissions),
      expiresAt: Number(row.expires_at),
    }
  }

  deleteSession(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
  }

  clearSessions(): void {
    this.db.prepare('DELETE FROM sessions').run()
  }

  purgeExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now())
  }

  // ── audit & stats ───────────────────────────────────────────────────────

  audit(actor: string | null, action: string, detail?: unknown): void {
    this.db.prepare('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)')
      .run(Date.now(), actor, action, detail === undefined ? null : JSON.stringify(detail))
  }

  stats(): ServerStats {
    const count = (sql: string): number => Number((this.db.prepare(sql).get() as { n: number }).n)
    let sqliteBytes = 0
    try {
      sqliteBytes = statSync(this.dbPath()).size
    } catch {
      sqliteBytes = 0
    }
    return {
      bases: count('SELECT COUNT(*) AS n FROM bases'),
      documents: count('SELECT COUNT(*) AS n FROM documents'),
      chunks: count('SELECT COUNT(*) AS n FROM chunks'),
      vectors: count('SELECT COUNT(*) AS n FROM vectors'),
      sqliteBytes,
      rawBytes: directoryBytes(this.rawDir),
    }
  }

  private dbPath(): string {
    return String((this.db.prepare('PRAGMA database_list').all() as Array<{ file: string }>)[0]?.file ?? '')
  }

  // ── row mappers ─────────────────────────────────────────────────────────

  private baseRow(row: Record<string, unknown>): BaseRow {
    return {
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind) as BaseKind,
      config: parseJsonObject(row.config),
      source: row.source ? (JSON.parse(String(row.source)) as BaseSource) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private baseFromRow(row: Record<string, unknown>): BaseSummary {
    const base = this.baseRow(row)
    return {
      ...base,
      source: base.source ?? undefined,
      shared: base.config.shared === true,
      documentCount: Number(row.document_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
    }
  }

  private documentRow(row: Record<string, unknown>): DocumentRow {
    return {
      id: String(row.id),
      baseId: String(row.base_id),
      relPath: String(row.rel_path),
      title: String(row.title),
      mime: String(row.mime),
      status: String(row.status) as DocumentStatus,
      error: row.error === null || row.error === undefined ? null : String(row.error),
      sha256: String(row.sha256 ?? ''),
      revision: String(row.revision ?? ''),
      pages: Number(row.pages ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      size: Number(row.size ?? 0),
      mtime: Number(row.mtime ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private documentSummary(row: Record<string, unknown>): DocumentSummary {
    const doc = this.documentRow(row)
    return {
      id: doc.id, baseId: doc.baseId, title: doc.title, relPath: doc.relPath, mime: doc.mime,
      status: doc.status, error: doc.error ?? undefined, pages: doc.pages, chunkCount: doc.chunkCount,
      size: doc.size, mtime: doc.mtime, updatedAt: doc.updatedAt,
    }
  }

  private chunkRow(row: Record<string, unknown>): ChunkRecord {
    return {
      id: String(row.id),
      documentId: String(row.document_id),
      baseId: String(row.base_id),
      index: Number(row.idx),
      text: String(row.text),
      heading: String(row.heading ?? ''),
      pageStart: row.page_start === null ? null : Number(row.page_start),
      pageEnd: row.page_end === null ? null : Number(row.page_end),
      charStart: Number(row.char_start),
      charEnd: Number(row.char_end),
      tokens: Number(row.tokens),
      sha256: String(row.sha256),
    }
  }
}

function directoryBytes(directory: string): number {
  let total = 0
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) total += directoryBytes(path)
      else if (entry.isFile()) {
        try {
          total += statSync(path).size
        } catch {
          // A file removed mid-walk simply does not count.
        }
      }
    }
  } catch {
    // Missing raw directory means zero bytes.
  }
  return total
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('base64url')}`
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(String(value ?? '{}'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function parseJsonArray(value: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(value ?? '[]'))
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function toBytes(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice()
}

function toFloat32(bytes: Uint8Array): Float32Array {
  const copy = bytes.slice()
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4))
}
