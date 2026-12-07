// src/knowledge/index.ts
import { Service } from "@deepseek-ai/cordis";
import { readFile as readFile5, stat } from "node:fs/promises";
import { join as join7 } from "node:path";

// src/knowledge/config.ts
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
var DEFAULT_CONFIG = {
  embeddingProvider: "none",
  embeddingBaseUrl: "",
  embeddingModel: "",
  embeddingApiKey: "",
  embeddingBatchSize: 32,
  rerankModel: "",
  rerankBaseUrl: "",
  rerankApiKey: "",
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 4,
  searchMode: "auto",
  aclMode: "postfilter",
  similarityThreshold: 0,
  rrfVectorWeight: 1,
  keepInternalMarkdown: true,
  ocrEnabled: true,
  ocrProvider: "tesseract",
  ocrEndpoint: "",
  ocrApiKey: "",
  ocrLanguage: "eng",
  ocrMinTextChars: 16,
  ovisPython: "",
  ovisPackageDir: "",
  ovisModelDir: "",
  ovisTimeoutSeconds: 900,
  ovisDpi: 200,
  ovisStartupTimeoutSeconds: 180,
  ovisMinFreeMiB: 1024,
  ocrFallback: "tesseract",
  ocrFallbackCooldownSeconds: 300,
  authMode: "none",
  allowLocalAdmin: true,
  adConfigPath: "",
  adBackend: "samba",
  adMockFile: "",
  adGroupPolicyFile: "",
  sharepoint: { tenantId: "", clientId: "", clientSecret: "", baseUrl: "", tokenUrl: "" },
  folderSyncSeconds: 60,
  localModelCacheDir: "",
  storageDir: ""
};
function dshHome() {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}
function resolveConfig(base, overrides) {
  if (!overrides) return base;
  const { sharepoint: _ignored, ...rest } = overrides;
  const merged = { ...base, ...stripUndefined(rest) };
  const sp = overrides.sharepoint ?? {};
  merged.sharepoint = {
    tenantId: sp.tenantId ?? base.sharepoint.tenantId,
    clientId: sp.clientId ?? base.sharepoint.clientId,
    clientSecret: sp.clientSecret ?? base.sharepoint.clientSecret,
    baseUrl: sp.baseUrl ?? base.sharepoint.baseUrl,
    tokenUrl: sp.tokenUrl ?? base.sharepoint.tokenUrl
  };
  return merged;
}
function stripUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== void 0 && v !== ""));
}
async function migrateLegacyConfig(home = dshHome()) {
  let raw;
  try {
    raw = JSON.parse(await readFile(join(home, "storages", "knowledge.json"), "utf8"));
  } catch {
    return {};
  }
  const global = rec(raw)?.["global"];
  const overrides = rec(global)?.["overrides"];
  if (!rec(overrides)) return {};
  const o = rec(overrides);
  const out = {};
  if (typeof o.ocrEnabled === "boolean") out.ocrEnabled = o.ocrEnabled;
  if (typeof o.keepInternalMarkdown === "boolean") out.keepInternalMarkdown = o.keepInternalMarkdown;
  if (typeof o.embeddingProvider === "string" && ["none", "openai", "ollama"].includes(o.embeddingProvider)) {
    out.embeddingProvider = o.embeddingProvider;
  }
  if (typeof o.embeddingBaseUrl === "string") out.embeddingBaseUrl = o.embeddingBaseUrl;
  if (typeof o.embeddingModel === "string") out.embeddingModel = o.embeddingModel;
  if (typeof o.ocrLanguage === "string") out.ocrLanguage = o.ocrLanguage;
  if (typeof o.chunkSize === "number") out.chunkSize = o.chunkSize;
  if (typeof o.chunkOverlap === "number") out.chunkOverlap = o.chunkOverlap;
  if (typeof o.topK === "number") out.topK = o.topK;
  if (typeof o.documentProcessorProvider === "string") out.ocrEnabled = o.ocrEnabled !== false;
  return out;
}
function rec(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}

// src/knowledge/store.ts
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join as join2 } from "node:path";
import { DatabaseSync } from "node:sqlite";
var Store = class {
  db;
  rawDir;
  constructor(file, rawDir) {
    mkdirSync(join2(file, ".."), { recursive: true });
    mkdirSync(rawDir, { recursive: true });
    this.rawDir = rawDir;
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.init();
  }
  init() {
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
    `);
  }
  close() {
    this.db.close();
  }
  // ── bases ───────────────────────────────────────────────────────────────
  listBases() {
    const rows = this.db.prepare(`
      SELECT b.*, (SELECT COUNT(*) FROM documents d WHERE d.base_id = b.id) AS document_count,
             (SELECT COUNT(*) FROM chunks c WHERE c.base_id = b.id) AS chunk_count
      FROM bases b ORDER BY b.created_at ASC
    `).all();
    return rows.map((row) => this.baseFromRow(row));
  }
  getBase(id) {
    const row = this.db.prepare("SELECT * FROM bases WHERE id = ?").get(id);
    return row ? this.baseRow(row) : void 0;
  }
  createBase(name, kind, source, config = {}) {
    const id = newId("b");
    const now = Date.now();
    this.db.prepare(
      "INSERT INTO bases (id, name, kind, config, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(id, name, kind, JSON.stringify(config), source ? JSON.stringify(source) : null, now, now);
    return this.getBase(id);
  }
  updateBase(id, patch) {
    const current = this.getBase(id);
    if (!current) return void 0;
    const name = patch.name ?? current.name;
    const source = patch.source === void 0 ? current.source : patch.source;
    const config = patch.config ?? current.config;
    this.db.prepare("UPDATE bases SET name = ?, source = ?, config = ?, updated_at = ? WHERE id = ?").run(name, source ? JSON.stringify(source) : null, JSON.stringify(config), Date.now(), id);
    return this.getBase(id);
  }
  deleteBase(id) {
    const docs = this.db.prepare("SELECT id FROM documents WHERE base_id = ?").all(id);
    for (const doc of docs) this.deleteDocument(doc.id);
    this.db.prepare("DELETE FROM bases WHERE id = ?").run(id);
    return true;
  }
  // ── documents ───────────────────────────────────────────────────────────
  listDocuments(baseId) {
    const rows = this.db.prepare(
      "SELECT * FROM documents WHERE base_id = ? ORDER BY title COLLATE NOCASE ASC"
    ).all(baseId);
    return rows.map((row) => this.documentSummary(row));
  }
  getDocument(id) {
    const row = this.db.prepare("SELECT * FROM documents WHERE id = ?").get(id);
    return row ? this.documentRow(row) : void 0;
  }
  findDocument(baseId, relPath) {
    const row = this.db.prepare("SELECT * FROM documents WHERE base_id = ? AND rel_path = ?").get(baseId, relPath);
    return row ? this.documentRow(row) : void 0;
  }
  upsertDocument(input) {
    const existing = this.findDocument(input.baseId, input.relPath);
    const now = Date.now();
    if (existing) {
      this.db.prepare(`
        UPDATE documents SET title = ?, mime = ?, sha256 = COALESCE(?, sha256),
          size = COALESCE(?, size), mtime = COALESCE(?, mtime), updated_at = ? WHERE id = ?
      `).run(input.title, input.mime, input.sha256 ?? null, input.size ?? null, input.mtime ?? null, now, existing.id);
      return this.getDocument(existing.id);
    }
    const id = newId("d");
    this.db.prepare(`
      INSERT INTO documents (id, base_id, rel_path, title, mime, status, sha256, size, mtime, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
    `).run(id, input.baseId, input.relPath, input.title, input.mime, input.sha256 ?? "", input.size ?? 0, input.mtime ?? 0, now, now);
    return this.getDocument(id);
  }
  setDocumentStatus(id, status, error = null) {
    this.db.prepare("UPDATE documents SET status = ?, error = ?, updated_at = ? WHERE id = ?").run(status, error, Date.now(), id);
  }
  /**
   * Store the parsed Markdown revision and replace its chunks atomically.
   * Chunks and vectors from the previous revision are removed first.
   */
  commitDocument(input) {
    this.db.exec("BEGIN");
    try {
      const previous = this.db.prepare("SELECT id FROM chunks WHERE document_id = ?").all(input.documentId);
      for (const chunk of previous) {
        this.db.prepare("DELETE FROM chunk_fts WHERE chunk_id = ?").run(chunk.id);
        this.db.prepare("DELETE FROM vectors WHERE chunk_id = ?").run(chunk.id);
      }
      this.db.prepare("DELETE FROM chunks WHERE document_id = ?").run(input.documentId);
      const insert = this.db.prepare(`
        INSERT INTO chunks (id, document_id, base_id, idx, text, heading, page_start, page_end, char_start, char_end, tokens, sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const fts = this.db.prepare("INSERT INTO chunk_fts (text, chunk_id) VALUES (?, ?)");
      for (const chunk of input.chunks) {
        insert.run(
          chunk.id,
          chunk.documentId,
          chunk.baseId,
          chunk.index,
          chunk.text,
          chunk.heading,
          chunk.pageStart,
          chunk.pageEnd,
          chunk.charStart,
          chunk.charEnd,
          chunk.tokens,
          chunk.sha256
        );
        fts.run(chunk.text, chunk.id);
      }
      const markdownSha = sha256Hex(input.markdown);
      this.db.prepare(`
        UPDATE documents SET status = 'ready', error = NULL, markdown = ?, markdown_sha = ?, revision = ?,
          pages = ?, chunk_count = ?, sha256 = ?, updated_at = ? WHERE id = ?
      `).run(input.markdown, markdownSha, input.revision, input.pages, input.chunks.length, input.sha256, Date.now(), input.documentId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  getMarkdown(documentId) {
    const row = this.db.prepare("SELECT markdown, markdown_sha, revision FROM documents WHERE id = ?").get(documentId);
    if (!row || row.markdown === null) return void 0;
    return { markdown: row.markdown, sha256: row.markdown_sha ?? "", revision: row.revision };
  }
  deleteDocument(id) {
    const chunks = this.db.prepare("SELECT id FROM chunks WHERE document_id = ?").all(id);
    this.db.exec("BEGIN");
    try {
      for (const chunk of chunks) {
        this.db.prepare("DELETE FROM chunk_fts WHERE chunk_id = ?").run(chunk.id);
        this.db.prepare("DELETE FROM vectors WHERE chunk_id = ?").run(chunk.id);
      }
      this.db.prepare("DELETE FROM chunks WHERE document_id = ?").run(id);
      this.db.prepare("DELETE FROM acl WHERE document_id = ?").run(id);
      this.db.prepare("DELETE FROM documents WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  // ── chunks & retrieval ──────────────────────────────────────────────────
  chunksForDocument(documentId) {
    const rows = this.db.prepare("SELECT * FROM chunks WHERE document_id = ? ORDER BY idx ASC").all(documentId);
    return rows.map((row) => this.chunkRow(row));
  }
  getChunk(chunkId) {
    const row = this.db.prepare(`
      SELECT c.*, d.title, d.revision FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ?
    `).get(chunkId);
    if (!row) return void 0;
    return { ...this.chunkRow(row), title: String(row.title), revision: String(row.revision) };
  }
  /** Lexical (BM25) candidates, restricted to the given bases. */
  lexicalSearch(baseIds, query, limit) {
    if (!baseIds.length) return [];
    const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter((term) => term.length >= 2) ?? [];
    const match = terms.sort((a, b) => b.length - a.length).slice(0, 12).map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
    if (!match) return [];
    const placeholders = baseIds.map(() => "?").join(",");
    const rows = this.db.prepare(`
      SELECT chunk_fts.chunk_id AS chunk_id, -bm25(chunk_fts) AS score
      FROM chunk_fts JOIN chunks ON chunks.id = chunk_fts.chunk_id
      WHERE chunk_fts MATCH ? AND chunks.base_id IN (${placeholders})
      ORDER BY bm25(chunk_fts) LIMIT ?
    `).all(match, ...baseIds, limit);
    return rows.map((row) => ({ chunkId: row.chunk_id, score: Number(row.score) }));
  }
  /** All embeddings for the given bases (for the in-memory vector lane). */
  vectorEntries(baseIds) {
    if (!baseIds.length) return [];
    const placeholders = baseIds.map(() => "?").join(",");
    const rows = this.db.prepare(`
      SELECT v.chunk_id AS chunk_id, v.dim AS dim, v.vec AS vec
      FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE c.base_id IN (${placeholders})
    `).all(...baseIds);
    return rows.map((row) => ({ chunkId: row.chunk_id, dim: row.dim, vector: toFloat32(row.vec) }));
  }
  putVectors(entries) {
    const insert = this.db.prepare("INSERT OR REPLACE INTO vectors (chunk_id, dim, vec) VALUES (?, ?, ?)");
    this.db.exec("BEGIN");
    try {
      for (const entry of entries) insert.run(entry.chunkId, entry.dim, toBytes(entry.vector));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  hasVectors(baseId) {
    const row = this.db.prepare("SELECT 1 FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE c.base_id = ? LIMIT 1").get(baseId);
    return row !== void 0;
  }
  // ── access-control snapshots (SharePoint) ───────────────────────────────
  replaceAcl(documentId, entries) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM acl WHERE document_id = ?").run(documentId);
      const insert = this.db.prepare("INSERT OR REPLACE INTO acl (document_id, kind, principal, permission) VALUES (?, ?, ?, ?)");
      for (const entry of entries) insert.run(documentId, entry.kind, entry.principal, entry.permission);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  aclForDocument(documentId) {
    return this.db.prepare("SELECT kind, principal, permission FROM acl WHERE document_id = ?").all(documentId);
  }
  documentsWithAcl(baseId) {
    return this.db.prepare("SELECT DISTINCT acl.document_id AS id FROM acl JOIN documents d ON d.id = acl.document_id WHERE d.base_id = ?").all(baseId).map((row) => row.id);
  }
  // ── meta ────────────────────────────────────────────────────────────────
  getMeta(key) {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row?.value;
  }
  setMeta(key, value) {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
  // ── sessions ────────────────────────────────────────────────────────────
  createSession(user, ttlMs) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO sessions (token, user_id, name, kind, groups, permissions, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(token, user.id, user.name, user.kind, JSON.stringify(user.groups), JSON.stringify(user.permissions), now, now + ttlMs);
    return token;
  }
  getSession(token) {
    const row = this.db.prepare("SELECT * FROM sessions WHERE token = ? AND expires_at > ?").get(token, Date.now());
    if (!row) return void 0;
    return {
      userId: String(row.user_id),
      name: String(row.name),
      kind: row.kind === "ad" ? "ad" : "local",
      groups: parseJsonArray(row.groups),
      permissions: parseJsonArray(row.permissions),
      expiresAt: Number(row.expires_at)
    };
  }
  deleteSession(token) {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }
  clearSessions() {
    this.db.prepare("DELETE FROM sessions").run();
  }
  purgeExpiredSessions() {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  }
  // ── audit & stats ───────────────────────────────────────────────────────
  audit(actor, action, detail) {
    this.db.prepare("INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)").run(Date.now(), actor, action, detail === void 0 ? null : JSON.stringify(detail));
  }
  stats() {
    const count = (sql) => Number(this.db.prepare(sql).get().n);
    let sqliteBytes = 0;
    try {
      sqliteBytes = statSync(this.dbPath()).size;
    } catch {
      sqliteBytes = 0;
    }
    return {
      bases: count("SELECT COUNT(*) AS n FROM bases"),
      documents: count("SELECT COUNT(*) AS n FROM documents"),
      chunks: count("SELECT COUNT(*) AS n FROM chunks"),
      vectors: count("SELECT COUNT(*) AS n FROM vectors"),
      sqliteBytes,
      rawBytes: directoryBytes(this.rawDir)
    };
  }
  dbPath() {
    return String(this.db.prepare("PRAGMA database_list").all()[0]?.file ?? "");
  }
  // ── row mappers ─────────────────────────────────────────────────────────
  baseRow(row) {
    return {
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind),
      config: parseJsonObject(row.config),
      source: row.source ? JSON.parse(String(row.source)) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }
  baseFromRow(row) {
    const base = this.baseRow(row);
    return {
      ...base,
      source: base.source ?? void 0,
      shared: base.config.shared === true,
      documentCount: Number(row.document_count ?? 0),
      chunkCount: Number(row.chunk_count ?? 0)
    };
  }
  documentRow(row) {
    return {
      id: String(row.id),
      baseId: String(row.base_id),
      relPath: String(row.rel_path),
      title: String(row.title),
      mime: String(row.mime),
      status: String(row.status),
      error: row.error === null || row.error === void 0 ? null : String(row.error),
      sha256: String(row.sha256 ?? ""),
      revision: String(row.revision ?? ""),
      pages: Number(row.pages ?? 0),
      chunkCount: Number(row.chunk_count ?? 0),
      size: Number(row.size ?? 0),
      mtime: Number(row.mtime ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }
  documentSummary(row) {
    const doc = this.documentRow(row);
    return {
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      relPath: doc.relPath,
      mime: doc.mime,
      status: doc.status,
      error: doc.error ?? void 0,
      pages: doc.pages,
      chunkCount: doc.chunkCount,
      size: doc.size,
      mtime: doc.mtime,
      updatedAt: doc.updatedAt
    };
  }
  chunkRow(row) {
    return {
      id: String(row.id),
      documentId: String(row.document_id),
      baseId: String(row.base_id),
      index: Number(row.idx),
      text: String(row.text),
      heading: String(row.heading ?? ""),
      pageStart: row.page_start === null ? null : Number(row.page_start),
      pageEnd: row.page_end === null ? null : Number(row.page_end),
      charStart: Number(row.char_start),
      charEnd: Number(row.char_end),
      tokens: Number(row.tokens),
      sha256: String(row.sha256)
    };
  }
};
function directoryBytes(directory) {
  let total = 0;
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join2(directory, entry.name);
      if (entry.isDirectory()) total += directoryBytes(path);
      else if (entry.isFile()) {
        try {
          total += statSync(path).size;
        } catch {
        }
      }
    }
  } catch {
  }
  return total;
}
function newId(prefix) {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}
function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(String(value ?? "[]"));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function toBytes(vector) {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice();
}
function toFloat32(bytes) {
  const copy = bytes.slice();
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

// src/knowledge/ingest.ts
import { createHash as createHash2, randomBytes as randomBytes2 } from "node:crypto";
import { mkdir, readdir, readFile as readFile2, writeFile } from "node:fs/promises";
import { basename, join as join3 } from "node:path";

// src/knowledge/chunk.ts
var PAGE_MARKER = /^<!--\s*page:\s*(\d+)\s*-->$/i;
function estimateTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length;
  const words = text.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g, " ").split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words * 1.3 + cjk));
}
function splitBlocks(markdown) {
  const blocks = [];
  const lines = [];
  let offset = 0;
  for (const line of markdown.split("\n")) {
    const start = offset;
    const end = offset + line.length;
    lines.push({ text: line, start, end });
    offset = end + 1;
  }
  let page = null;
  let paragraph = null;
  let i = 0;
  const flush = () => {
    if (!paragraph) return;
    const text = paragraph.lines.join("\n");
    if (text.trim()) blocks.push({ kind: "paragraph", text, start: paragraph.start, end: paragraph.end, page });
    paragraph = null;
  };
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.text.trim();
    const pageMatch = PAGE_MARKER.exec(trimmed);
    if (pageMatch) {
      flush();
      page = Number(pageMatch[1]);
      i++;
      continue;
    }
    if (/^(```|~~~)/.test(trimmed)) {
      flush();
      const fence = trimmed.slice(0, 3);
      const start = line.start;
      const body = [line.text];
      let end = line.end;
      i++;
      while (i < lines.length) {
        body.push(lines[i].text);
        end = lines[i].end;
        const closing = lines[i].text.trim().startsWith(fence) && lines[i].text.trim() === fence;
        i++;
        if (closing) break;
      }
      blocks.push({ kind: "code", text: body.join("\n"), start, end, page });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line.text);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", text: line.text, start: line.start, end: line.end, page, headingLevel: heading[1].length });
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line.text)) {
      flush();
      const start = line.start;
      const body = [line.text];
      let end = line.end;
      i++;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i].text)) {
        body.push(lines[i].text);
        end = lines[i].end;
        i++;
      }
      blocks.push({ kind: "table", text: body.join("\n"), start, end, page });
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line.text)) {
      flush();
      const start = line.start;
      const body = [line.text];
      let end = line.end;
      i++;
      while (i < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i].text) || /^\s{2,}\S/.test(lines[i].text))) {
        body.push(lines[i].text);
        end = lines[i].end;
        i++;
      }
      blocks.push({ kind: "list", text: body.join("\n"), start, end, page });
      continue;
    }
    if (!trimmed) {
      flush();
      i++;
      continue;
    }
    paragraph ??= { lines: [], start: line.start, end: line.end };
    paragraph.lines.push(line.text);
    paragraph.end = line.end;
    i++;
  }
  flush();
  return blocks;
}
function splitOversized(text, start, budget) {
  const out = [];
  let cursor = 0;
  while (cursor < text.length) {
    const remaining = text.slice(cursor);
    if (estimateTokens(remaining) <= budget) {
      out.push({ text: remaining, start: start + cursor, end: start + text.length });
      break;
    }
    let end = Math.min(remaining.length, cursor + budget * 4);
    const window = text.slice(cursor, end);
    const lastBreak = Math.max(
      window.lastIndexOf(". "),
      window.lastIndexOf("\u3002"),
      window.lastIndexOf("! "),
      window.lastIndexOf("? "),
      window.lastIndexOf("\n")
    );
    if (lastBreak > window.length * 0.4) end = cursor + lastBreak + 1;
    out.push({ text: text.slice(cursor, end), start: start + cursor, end: start + end });
    cursor = end;
  }
  return out;
}
function chunkMarkdown(markdown, options) {
  const gap = Math.max(0, options.chunkOverlap);
  const blocks = splitBlocks(markdown);
  if (!blocks.length) return [];
  const expanded = [];
  for (const block of blocks) {
    const tokens = estimateTokens(block.text);
    if (tokens > options.chunkSize && (block.kind === "paragraph" || block.kind === "list")) {
      for (const piece of splitOversized(block.text, block.start, options.chunkSize)) {
        expanded.push({ ...block, text: piece.text, start: piece.start, end: piece.end });
      }
    } else {
      expanded.push(block);
    }
  }
  const chunkTokenCounts = expanded.map((block) => estimateTokens(block.text));
  const chunks = [];
  let start = 0;
  while (start < expanded.length) {
    let end = start;
    let tokens = 0;
    while (end < expanded.length) {
      const blockTokens = chunkTokenCounts[end];
      if (end > start && tokens + blockTokens > options.chunkSize) break;
      tokens += blockTokens;
      end++;
    }
    if (end === start) end = start + 1;
    const first = expanded[start];
    const last = expanded[end - 1];
    const pageStart = first.page;
    const pageEnd = last.page;
    const stack = [];
    for (let b = 0; b < end; b++) {
      const block = expanded[b];
      if (block.kind !== "heading") continue;
      const level = block.headingLevel ?? 1;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, text: block.text.replace(/^#{1,6}\s+/, "").trim() });
    }
    const heading = stack.map((entry) => entry.text).join(" > ");
    const charStart = first.start;
    const charEnd = last.end;
    const text = markdown.slice(charStart, charEnd);
    chunks.push({
      index: chunks.length,
      text,
      heading,
      pageStart,
      pageEnd,
      charStart,
      charEnd,
      tokens: estimateTokens(text)
    });
    if (end >= expanded.length) break;
    let next = end;
    if (gap > 0) {
      let overlapTokens = 0;
      let candidate = end;
      while (candidate > start + 1) {
        const blockTokens = chunkTokenCounts[candidate - 1];
        if (overlapTokens + blockTokens > gap) break;
        overlapTokens += blockTokens;
        candidate--;
      }
      next = Math.max(candidate, start + 1, end - 1);
    }
    start = next;
  }
  return chunks;
}

// src/knowledge/embed.ts
function createEmbedder(config) {
  if (config.embeddingProvider === "none" || !config.embeddingModel) return void 0;
  if (config.embeddingProvider === "ollama") {
    return new OllamaEmbedder(config.embeddingBaseUrl || "http://127.0.0.1:11434", config.embeddingModel);
  }
  return new OpenAIEmbedder(
    config.embeddingBaseUrl || "https://api.openai.com/v1",
    config.embeddingModel,
    config.embeddingApiKey
  );
}
var OpenAIEmbedder = class {
  constructor(baseUrl, model, apiKey, fetchImpl = fetch) {
    this.baseUrl = baseUrl;
    this.model = model;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }
  async embed(texts) {
    const body = await withRetry(async () => {
      const response = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}
        },
        body: JSON.stringify({ model: this.model, input: texts })
      });
      if (!response.ok) throw new HttpEmbeddingError(response.status, await response.text().catch(() => ""));
      return await response.json();
    }, "OpenAI-compatible embeddings");
    const rows = body.data ?? [];
    if (rows.length !== texts.length) throw new Error(`Embedding endpoint returned ${rows.length} vectors for ${texts.length} inputs`);
    return rows.sort((a, b) => a.index - b.index).map((row) => normalize(Float32Array.from(row.embedding)));
  }
};
var OllamaEmbedder = class {
  constructor(baseUrl, model, fetchImpl = fetch) {
    this.baseUrl = baseUrl;
    this.model = model;
    this.fetchImpl = fetchImpl;
  }
  async embed(texts) {
    const body = await withRetry(async () => {
      const response = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts })
      });
      if (!response.ok) throw new HttpEmbeddingError(response.status, await response.text().catch(() => ""));
      return await response.json();
    }, "Ollama embeddings");
    const rows = body.embeddings ?? [];
    if (rows.length !== texts.length) throw new Error(`Ollama returned ${rows.length} vectors for ${texts.length} inputs`);
    return rows.map((row) => normalize(Float32Array.from(row)));
  }
};
var HttpEmbeddingError = class extends Error {
  constructor(status, body) {
    super(`Embedding request failed (${status})${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.status = status;
  }
};
async function withRetry(run2, label) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await run2();
    } catch (error) {
      lastError = error;
      const status = error instanceof HttpEmbeddingError ? error.status : 0;
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
    }
  }
  throw new Error(`${label} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
function normalize(vector) {
  let norm = 0;
  for (let i = 0; i < vector.length; i++) norm += vector[i] * vector[i];
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / norm;
  return out;
}
function dot(a, b) {
  const length = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < length; i++) sum += a[i] * b[i];
  return sum;
}

// src/knowledge/parse.ts
import { extname } from "node:path";
var TEXT_EXTENSIONS = /* @__PURE__ */ new Set([".txt", ".md", ".markdown", ".mdx", ".csv", ".json", ".jsonl", ".yaml", ".yml", ".log", ".xml", ".rst", ".ini", ".toml"]);
var OFFICE_EXTENSIONS = /* @__PURE__ */ new Set([".docx", ".pptx", ".xlsx", ".xls", ".epub"]);
var HTML_EXTENSIONS = /* @__PURE__ */ new Set([".html", ".htm"]);
function extensionOf(name) {
  return extname(name).toLowerCase();
}
function isSupported(name) {
  const ext = extensionOf(name);
  return ext === ".pdf" || ext === ".doc" || TEXT_EXTENSIONS.has(ext) || OFFICE_EXTENSIONS.has(ext) || HTML_EXTENSIONS.has(ext);
}
function mimeFor(name) {
  const ext = extensionOf(name);
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (ext === ".pptx") return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (ext === ".xlsx" || ext === ".xls") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (ext === ".epub") return "application/epub+zip";
  if (HTML_EXTENSIONS.has(ext)) return "text/html";
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "text/markdown";
  if (ext === ".csv") return "text/csv";
  if (ext === ".json" || ext === ".jsonl") return "application/json";
  if (ext === ".txt" || ext === ".rst" || ext === ".log") return "text/plain";
  return "application/octet-stream";
}
async function parseFile(name, buffer, options) {
  const ext = extensionOf(name);
  if (ext === ".pdf") return parsePdf(buffer, options);
  if (ext === ".docx") return parseDocx(buffer);
  if (ext === ".doc") return parseLegacyDoc(buffer);
  if (ext === ".pptx") return parsePptx(buffer);
  if (ext === ".xlsx" || ext === ".xls") return parseXlsx(buffer);
  if (ext === ".epub") return parseEpub(buffer);
  if (HTML_EXTENSIONS.has(ext)) return parseHtml(buffer);
  if (TEXT_EXTENSIONS.has(ext)) return parseText(buffer);
  throw new Error(`Unsupported file type: ${ext || "(none)"}`);
}
function decodeUtf8(buffer) {
  return new TextDecoder("utf-8", { fatal: false }).decode(buffer);
}
function normalizeMarkdown(text) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
function parseText(buffer) {
  return { markdown: normalizeMarkdown(decodeUtf8(buffer)), pages: 1, ocrPages: 0, warnings: [] };
}
async function turndown(html) {
  const { default: TurndownService } = await import("turndown");
  const service = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  return service.turndown(html);
}
async function parseHtml(buffer) {
  const html = decodeUtf8(buffer);
  const cleaned = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<nav[\s\S]*?<\/nav>/gi, "");
  return { markdown: normalizeMarkdown(await turndown(cleaned)), pages: 1, ocrPages: 0, warnings: [] };
}
async function parseDocx(buffer) {
  const { default: mammoth } = await import("mammoth");
  const result = await mammoth.convertToHtml({ buffer: Buffer.from(buffer) });
  const markdown = normalizeMarkdown(await turndown(result.value));
  return {
    markdown,
    pages: 1,
    ocrPages: 0,
    warnings: result.messages.filter((message) => message.type === "warning").slice(0, 20).map((message) => message.message)
  };
}
async function parseLegacyDoc(buffer) {
  const text = decodeUtf8(buffer).replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]+/g, " ");
  return {
    markdown: normalizeMarkdown(text),
    pages: 1,
    ocrPages: 0,
    warnings: ["Legacy .doc text extraction is lossy; convert to .docx or PDF for best results."]
  };
}
async function parsePptx(buffer) {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files).filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path)).sort((a, b) => slideNumber(a) - slideNumber(b));
  const parts = [];
  for (const [index, path] of slides.entries()) {
    const xml = await zip.file(path).async("string");
    const runs = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((match) => decodeXml(match[1])).filter(Boolean);
    if (!runs.length) continue;
    parts.push(`## Slide ${index + 1}

${runs.join("\n")}`);
  }
  return { markdown: normalizeMarkdown(parts.join("\n\n")), pages: slides.length, ocrPages: 0, warnings: [] };
}
function slideNumber(path) {
  return Number(/slide(\d+)\.xml$/.exec(path)?.[1] ?? 0);
}
async function parseXlsx(buffer) {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(buffer);
  const shared = [];
  const sharedFile = zip.file("xl/sharedStrings.xml");
  if (sharedFile) {
    const xml = await sharedFile.async("string");
    for (const match of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const runs = [...match[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((run2) => decodeXml(run2[1]));
      shared.push(runs.join(""));
    }
  }
  const sheets = Object.keys(zip.files).filter((path) => /^xl\/worksheets\/sheet\d+\.xml$/.test(path)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0));
  const parts = [];
  for (const [index, path] of sheets.entries()) {
    const xml = await zip.file(path).async("string");
    const rows = [];
    for (const rowMatch of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cell of rowMatch[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cell[1];
        const body = cell[2];
        const valueMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
        const inline = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1])).join("");
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        let value = inline;
        if (!value && valueMatch) {
          value = type === "s" ? shared[Number(valueMatch[1])] ?? "" : decodeXml(valueMatch[1]);
        }
        cells.push(value.replace(/\|/g, "\\|").replace(/\n/g, " "));
        const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1];
        if (ref) {
          const column = columnIndex(ref);
          while (cells.length < column) cells.push("");
        }
      }
      if (cells.some((cell) => cell.trim())) rows.push(cells);
    }
    if (!rows.length) continue;
    const width = Math.max(...rows.map((row) => row.length));
    const lines = rows.map((row) => `| ${[...row, ...Array(width - row.length).fill("")].join(" | ")} |`);
    lines.splice(1, 0, `| ${Array(width).fill("---").join(" | ")} |`);
    parts.push(`## Sheet ${index + 1}

${lines.join("\n")}`);
  }
  return { markdown: normalizeMarkdown(parts.join("\n\n")), pages: sheets.length, ocrPages: 0, warnings: [] };
}
function columnIndex(letters) {
  let value = 0;
  for (const char of letters) value = value * 26 + (char.charCodeAt(0) - 64);
  return value;
}
async function parseEpub(buffer) {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(buffer);
  const pages = Object.keys(zip.files).filter((path) => /\.(x?html?|xht)$/i.test(path)).sort();
  const parts = [];
  for (const path of pages) {
    const html = await zip.file(path).async("string");
    const md = await turndown(html.replace(/<script[\s\S]*?<\/script>/gi, ""));
    if (md.trim()) parts.push(md.trim());
  }
  return { markdown: normalizeMarkdown(parts.join("\n\n")), pages: pages.length, ocrPages: 0, warnings: [] };
}
function decodeXml(value) {
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));
}
async function extractPdfText(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true
  }).promise;
  const pages = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if (typeof item.str !== "string") continue;
      text += item.str;
      if (item.hasEOL) text += "\n";
    }
    pages.push({ page: pageNumber, text: text.replace(/[ \t]+/g, " ").trim() });
    page.cleanup();
  }
  await document.destroy().catch(() => void 0);
  return pages;
}
async function renderPagePng(buffer, pageNumber, dpi) {
  const mupdf = await import("mupdf");
  const document = mupdf.Document.openDocument(Buffer.from(buffer), "application/pdf");
  const page = document.loadPage(pageNumber);
  const scale = dpi / 72;
  const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
  const png = pixmap.asPNG();
  return new Uint8Array(png);
}
async function parsePdf(buffer, options) {
  if (options.ocrEnabled && options.ocr.recognizePdf) {
    try {
      const result = await options.ocr.recognizePdf(buffer);
      const parts2 = result.pages.map((page) => `<!-- page: ${page.page} -->

${page.text.trim()}`);
      return {
        markdown: normalizeMarkdown(parts2.join("\n\n")),
        pages: result.pages.length,
        ocrPages: result.ocrPages,
        warnings: result.warnings
      };
    } catch {
    }
  }
  const pages = await extractPdfText(buffer);
  const warnings = [];
  const parts = [];
  let ocrPages = 0;
  for (const page of pages) {
    let text = page.text;
    if (options.ocrEnabled && text.replace(/\s+/g, "").length < options.ocrMinTextChars) {
      try {
        const png = await renderPagePng(buffer, page.page - 1, 200);
        const recognized = (await options.ocr.recognize(png, options.ocrLanguage)).trim();
        if (recognized) {
          text = recognized;
          ocrPages++;
        }
      } catch (error) {
        warnings.push(`Page ${page.page}: OCR failed (${error instanceof Error ? error.message : String(error)}).`);
      }
    }
    parts.push(`<!-- page: ${page.page} -->

${text}`);
  }
  return { markdown: normalizeMarkdown(parts.join("\n\n")), pages: pages.length, ocrPages, warnings };
}

// src/knowledge/ingest.ts
var Ingestor = class {
  constructor(deps) {
    this.deps = deps;
  }
  /** Ingest from a file on disk (folder sources, path imports). */
  async ingestPath(baseId, absolutePath, relPath) {
    const started = Date.now();
    const buffer = new Uint8Array(await readFile2(absolutePath));
    return this.ingestBuffer(baseId, basename(absolutePath), buffer, {
      relPath,
      sourcePath: absolutePath,
      started
    });
  }
  /** Ingest an uploaded or downloaded buffer. */
  async ingestUpload(baseId, name, buffer) {
    return this.ingestBuffer(baseId, name, buffer, { relPath: name, started: Date.now(), keepRaw: true });
  }
  async ingestBuffer(baseId, name, buffer, options) {
    const { store, configForBase, ocr } = this.deps;
    const config = configForBase(baseId);
    const sha256 = createHash2("sha256").update(buffer).digest("hex");
    const title = name.replace(/\.[^.]+$/, "");
    const existing = store.findDocument(baseId, options.relPath);
    if (existing && existing.status === "ready" && existing.sha256 === sha256) {
      return { documentId: existing.id, title: existing.title, status: "unchanged", chunks: existing.chunkCount, pages: existing.pages, ms: Date.now() - options.started };
    }
    const document = store.upsertDocument({
      baseId,
      relPath: options.relPath,
      title,
      mime: mimeFor(name),
      sha256,
      size: buffer.byteLength,
      mtime: Date.now()
    });
    store.setDocumentStatus(document.id, "parsing");
    try {
      if (options.keepRaw) await this.saveRaw(document.id, name, buffer);
      const parsed = await parseFile(name, buffer, {
        ocr,
        ocrEnabled: config.ocrEnabled && config.ocrProvider !== "none",
        ocrLanguage: config.ocrLanguage,
        ocrMinTextChars: config.ocrMinTextChars
      });
      if (!parsed.markdown.trim()) throw new Error("The document produced no text (empty file or unreadable pages)");
      store.setDocumentStatus(document.id, "indexing");
      const drafts = chunkMarkdown(parsed.markdown, { chunkSize: config.chunkSize, chunkOverlap: config.chunkOverlap });
      if (!drafts.length) throw new Error("The document produced no indexable passages");
      const revision = createHash2("sha256").update(parsed.markdown).digest("hex").slice(0, 16);
      const chunks = drafts.map((draft) => toChunkRecord(document.id, baseId, draft));
      store.commitDocument({ documentId: document.id, markdown: parsed.markdown, revision, pages: parsed.pages, sha256, chunks });
      let warning;
      const embedder = createEmbedder(config);
      if (embedder && chunks.length) {
        try {
          const batchSize = Math.max(1, config.embeddingBatchSize);
          for (let offset = 0; offset < chunks.length; offset += batchSize) {
            const batch = chunks.slice(offset, offset + batchSize);
            const texts = batch.map((chunk) => `${title}
${chunk.heading}

${chunk.text}`);
            const vectors = await embedder.embed(texts);
            store.putVectors(batch.map((chunk, index) => ({ chunkId: chunk.id, dim: vectors[index]?.length ?? 0, vector: vectors[index] })));
          }
        } catch (error) {
          warning = `Embedding failed: ${error instanceof Error ? error.message : String(error)}; lexical search still works.`;
        }
      }
      if (parsed.warnings.length) {
        warning = [warning, ...parsed.warnings].filter(Boolean).join(" ");
      }
      return {
        documentId: document.id,
        title,
        status: "ready",
        chunks: chunks.length,
        pages: parsed.pages,
        error: warning,
        ms: Date.now() - options.started
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      store.setDocumentStatus(document.id, "failed", message);
      return { documentId: document.id, title, status: "failed", chunks: 0, pages: 0, error: message, ms: Date.now() - options.started };
    }
  }
  async saveRaw(documentId, name, buffer) {
    const dir = join3(this.deps.store.rawDir, documentId);
    await mkdir(dir, { recursive: true });
    await writeFile(join3(dir, safeName(name)), buffer);
  }
  /** Absolute path of a retained original upload, when one exists. */
  async rawPath(documentId) {
    const directory = join3(this.deps.store.rawDir, documentId);
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      const file = entries.find((entry) => entry.isFile());
      return file ? join3(directory, file.name) : void 0;
    } catch {
      return void 0;
    }
  }
};
function safeName(name) {
  return basename(name).replace(/[^\w.\- ]+/g, "_").slice(0, 160) || "document";
}
function toChunkRecord(documentId, baseId, draft) {
  return {
    id: `c_${randomBytes2(9).toString("base64url")}`,
    documentId,
    baseId,
    index: draft.index,
    text: draft.text,
    heading: draft.heading,
    pageStart: draft.pageStart,
    pageEnd: draft.pageEnd,
    charStart: draft.charStart,
    charEnd: draft.charEnd,
    tokens: draft.tokens,
    sha256: createHash2("sha256").update(draft.text).digest("hex")
  };
}

// src/knowledge/ocr.ts
import { execFile, spawn } from "node:child_process";
import { mkdir as mkdir2, mkdtemp, readdir as readdir2, rm, writeFile as writeFile2 } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join4 } from "node:path";
var IDLE_MS = 5 * 6e4;
var TesseractOcr = class {
  constructor(cacheDir) {
    this.cacheDir = cacheDir;
  }
  worker;
  language = "";
  timer;
  async getWorker(language) {
    if (this.worker && this.language === language) return this.worker;
    await this.dispose();
    this.language = language;
    this.worker = (async () => {
      await mkdir2(join4(this.cacheDir, "tesseract"), { recursive: true });
      const { createWorker } = await import("tesseract.js");
      return createWorker(language, 1, {
        cachePath: join4(this.cacheDir, "tesseract"),
        logger: () => void 0
      });
    })();
    return this.worker;
  }
  async recognize(image, language) {
    const worker = await this.getWorker(language);
    const result = await worker.recognize(Buffer.from(image));
    this.arm();
    return result.data.text;
  }
  arm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.dispose(), IDLE_MS);
    this.timer.unref();
  }
  async dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = void 0;
    const worker = this.worker;
    this.worker = void 0;
    if (worker) {
      try {
        await (await worker).terminate();
      } catch {
      }
    }
  }
};
var ExternalOcr = class {
  constructor(endpoint, apiKey, fetchImpl = fetch) {
    this.endpoint = endpoint;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }
  async recognize(image, language) {
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}
      },
      body: JSON.stringify({ image: Buffer.from(image).toString("base64"), language })
    });
    if (!response.ok) throw new Error(`OCR endpoint answered ${response.status}`);
    const body = await response.json();
    if (typeof body.text !== "string") throw new Error("OCR endpoint returned no text");
    return body.text;
  }
  async dispose() {
  }
};
var DisabledOcr = class {
  async recognize() {
    return "";
  }
  async dispose() {
  }
};
var OvisOcr = class {
  constructor(options) {
    this.options = options;
  }
  child;
  queue = Promise.resolve();
  buffer = "";
  pending = /* @__PURE__ */ new Map();
  nextId = 1;
  stderr = "";
  started = false;
  async recognize() {
    throw new Error("The OvisOCR3 pipeline reads PDFs; images use the tesseract path");
  }
  async recognizePdf(pdf) {
    return this.serialize(async () => {
      const directory = await mkdtemp(join4(tmpdir(), "kb2-ovis-"));
      const input = join4(directory, "document.pdf");
      try {
        await writeFile2(input, pdf);
        const response = await this.request(input);
        if (response.status === "error") throw new Error(response.error?.message ?? "OvisOCR3 failed");
        const pages = (response.page_results ?? []).filter((row) => typeof row.page === "number" && row.page > 0).map((row) => ({ page: row.page, text: String(row.text ?? "") }));
        if (!pages.length) throw new Error("OvisOCR3 returned no pages");
        const ocrPages = (response.page_results ?? []).filter((row) => row.method && row.method !== "native_pdf").length;
        const warnings = (response.review_pages ?? []).length ? [`OvisOCR3 flagged pages ${response.review_pages.join(", ")} for review.`] : [];
        return { pages, ocrPages, warnings, complete: response.status !== "partial" };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
  serialize(task) {
    const run2 = this.queue.then(task, task);
    this.queue = run2.catch(() => void 0);
    return run2;
  }
  ensureWorker() {
    if (this.child) return this.child;
    const child = spawn(this.options.python, ["-m", "ovisocr3_pipeline", "worker", "--model-dir", this.options.modelDir], {
      env: { ...process.env, PYTHONPATH: this.options.packageDir, PYTHONUNBUFFERED: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4e3);
    });
    child.on("exit", () => {
      this.child = void 0;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`OvisOCR3 worker exited${this.stderr ? `: ${this.stderr.slice(-400)}` : ""}`));
        this.pending.delete(id);
      }
    });
    child.on("error", (error) => {
      this.child = void 0;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
        this.pending.delete(id);
      }
    });
    return child;
  }
  onData(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.onLine(line);
      index = this.buffer.indexOf("\n");
    }
  }
  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const id = message.id;
    if (!id) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(message);
  }
  request(input) {
    return new Promise((resolve, reject) => {
      const worker = this.ensureWorker();
      const id = `kb2-${this.nextId++}`;
      const budget = this.started ? this.options.timeoutMs : this.options.startupTimeoutMs ?? this.options.timeoutMs;
      this.started = true;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.child?.kill("SIGKILL");
        this.child = void 0;
        this.started = false;
        reject(new Error(`OvisOCR3 timed out after ${Math.round(budget / 1e3)}s`));
      }, budget);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      worker.stdin.write(JSON.stringify({ version: 1, id, input, ocr_only: false, dpi: this.options.dpi }) + "\n");
    });
  }
  async dispose() {
    const child = this.child;
    this.child = void 0;
    if (child) {
      child.stdin.end();
      child.kill("SIGTERM");
    }
  }
};
async function discoverOvis(dshHomeDir) {
  const root = join4(dshHomeDir, "storages", "knowledge-markdown-v1", "ocr", "ocr3");
  const releases = join4(root, "releases");
  const models = join4(root, "models");
  try {
    const releaseIds = await readdir2(releases);
    const modelIds = await readdir2(models);
    const modelDir = modelIds.map((id) => join4(models, id)).find((dir) => existsSync(join4(dir, "ovisocr3-installed.json")));
    if (!modelDir) return void 0;
    for (const id of releaseIds) {
      const release = join4(releases, id);
      const python = join4(release, "venv", "bin", "python");
      const packageDir = join4(release, "package");
      if (existsSync(python) && existsSync(join4(packageDir, "ovisocr3_pipeline"))) {
        return { python, packageDir, modelDir, timeoutMs: 9e5, dpi: 200 };
      }
    }
  } catch {
    return void 0;
  }
  return void 0;
}
var OvisFallbackOcr = class {
  constructor(options) {
    this.options = options;
  }
  downUntil = 0;
  async recognizePdf(pdf) {
    if (Date.now() < this.downUntil) {
      throw new Error("OvisOCR3 is cooling down after a GPU failure");
    }
    if (this.options.minFreeMiB > 0) {
      const free = await gpuFreeMiB();
      if (free !== void 0 && free < this.options.minFreeMiB) {
        this.downUntil = Date.now() + this.options.cooldownMs;
        throw new Error(`GPU busy: ${free} MiB free`);
      }
    }
    try {
      return await this.options.primary.recognizePdf(pdf);
    } catch (error) {
      this.downUntil = Date.now() + this.options.cooldownMs;
      throw error;
    }
  }
  recognize(image, language) {
    return this.options.fallback.recognize(image, language);
  }
  async dispose() {
    await this.options.primary.dispose();
    await this.options.fallback.dispose();
  }
};
function gpuFreeMiB() {
  return new Promise((resolve) => {
    execFile("nvidia-smi", ["--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"], { timeout: 4e3 }, (error, stdout) => {
      if (error) return resolve(void 0);
      const [total, used] = String(stdout).trim().split(/\s*,\s*/).map(Number);
      resolve(Number.isFinite(total) && Number.isFinite(used) ? Math.max(0, total - used) : void 0);
    });
  });
}

// src/shared/citations.ts
function citationPath(documentId, chunkId, revision) {
  return `/knowledge/documents/${documentId}/markdown/${revision}?chunk=${chunkId}&view=1#citation`;
}

// src/knowledge/retrieve.ts
var RRF_K = 60;
var POOL = 60;
var Retriever = class {
  constructor(store, config, fetchImpl) {
    this.store = store;
    this.config = config;
    this.fetchImpl = fetchImpl ?? fetch;
  }
  vectorCache = /* @__PURE__ */ new Map();
  fetchImpl;
  invalidate(baseId) {
    if (baseId === void 0) this.vectorCache.clear();
    else this.vectorCache.delete(baseId);
  }
  async search(options, access) {
    const started = Date.now();
    const config = this.config();
    const mode = options.mode === "lexical" || options.mode === "vector" ? options.mode : options.mode === "auto" ? this.embedder() ? "hybrid" : "lexical" : "hybrid";
    const wantVector = mode !== "lexical" && this.embedder() !== void 0;
    const wantLexical = mode !== "vector";
    const lexical = wantLexical ? this.store.lexicalSearch(options.baseIds, options.query, POOL * 2) : [];
    const vector = wantVector ? await this.vectorLane(options.query, options.baseIds) : [];
    const fusedAll = fuse(lexical, vector, config.rrfVectorWeight);
    const aclStarted = Date.now();
    const aclMode = options.aclMode ?? "prefilter";
    const chunkCache = /* @__PURE__ */ new Map();
    const chunkOf = (chunkId) => {
      if (!chunkCache.has(chunkId)) chunkCache.set(chunkId, this.store.getChunk(chunkId));
      return chunkCache.get(chunkId);
    };
    const docOf = (chunkId) => chunkOf(chunkId)?.documentId;
    const uniqueDocs = (candidates) => [...new Set(candidates.map((candidate) => docOf(candidate.chunkId)).filter((id) => !!id))];
    let checked = 0;
    let hidden = 0;
    let visible;
    if (!access) {
      visible = fuse(lexical, vector, config.rrfVectorWeight);
    } else if (aclMode === "prefilter") {
      const ids = uniqueDocs([...lexical, ...vector]);
      const allowed = await access(ids);
      checked = ids.length;
      hidden = checked - allowed.size;
      const keep = (candidate) => {
        const docId = docOf(candidate.chunkId);
        return docId !== void 0 && allowed.has(docId);
      };
      visible = fuse(lexical.filter(keep), vector.filter(keep), config.rrfVectorWeight);
    } else {
      const target = Math.max(options.topK * 2, options.topK + 5);
      const batchSize = 32;
      visible = [];
      for (let offset = 0; offset < fusedAll.length && visible.length < target; offset += batchSize) {
        const batch = fusedAll.slice(offset, offset + batchSize);
        const ids = uniqueDocs(batch);
        const allowed = await access(ids);
        checked += ids.length;
        hidden += ids.length - allowed.size;
        for (const candidate of batch) {
          const docId = docOf(candidate.chunkId);
          if (docId !== void 0 && allowed.has(docId)) visible.push(candidate);
        }
      }
    }
    const aclMs = Date.now() - aclStarted;
    let ordered = visible.slice(0, Math.max(options.topK, config.topK));
    let reranked = false;
    if (config.rerankModel && config.rerankBaseUrl && ordered.length > 1) {
      try {
        ordered = await this.rerank(options.query, ordered, config);
        reranked = true;
      } catch {
      }
    }
    if (access && ordered.length) {
      const docs = ordered.map((candidate) => chunkOf(candidate.chunkId)?.documentId).filter((id) => !!id);
      if (docs.length) {
        const finalAllowed = await access([...new Set(docs)]);
        ordered = ordered.filter((candidate) => {
          const chunk = chunkOf(candidate.chunkId);
          return chunk !== void 0 && finalAllowed.has(chunk.documentId);
        });
      }
    }
    const hits = [];
    for (const candidate of ordered) {
      const chunk = chunkOf(candidate.chunkId);
      if (!chunk) continue;
      const vectorScore = candidate.vectorScore ?? null;
      if (config.similarityThreshold > 0 && vectorScore !== null && vectorScore < config.similarityThreshold && candidate.lexicalScore === null) {
        continue;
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
        citation: citationPath(chunk.documentId, chunk.id, chunk.revision)
      });
      if (hits.length >= options.topK) break;
    }
    return {
      hits,
      mode,
      tookMs: Date.now() - started,
      acl: access ? { checked, hidden, ms: aclMs, mode: aclMode } : void 0,
      reranked
    };
  }
  embedder() {
    return createEmbedder(this.config());
  }
  async vectorLane(query, baseIds) {
    const embedder = this.embedder();
    if (!embedder) return [];
    const [queryVector] = await embedder.embed([query]);
    if (!queryVector) return [];
    const scored = [];
    for (const baseId of baseIds) {
      let entries = this.vectorCache.get(baseId);
      if (!entries) {
        entries = this.store.vectorEntries([baseId]);
        this.vectorCache.set(baseId, entries);
      }
      for (const entry of entries) {
        scored.push({ chunkId: entry.chunkId, score: dot(queryVector, entry.vector) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, POOL * 2);
  }
  async rerank(query, candidates, config) {
    const documents = candidates.map((candidate) => {
      const chunk = this.store.getChunk(candidate.chunkId);
      return chunk ? (chunk.heading ? `${chunk.heading}

${chunk.text}` : chunk.text).slice(0, 4e3) : "";
    });
    const response = await this.fetchImpl(`${config.rerankBaseUrl.replace(/\/+$/, "")}/rerank`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...config.rerankApiKey ? { authorization: `Bearer ${config.rerankApiKey}` } : {}
      },
      body: JSON.stringify({ model: config.rerankModel, query, documents, top_n: documents.length })
    });
    if (!response.ok) throw new Error(`Rerank failed (${response.status})`);
    const body = await response.json();
    const scores = /* @__PURE__ */ new Map();
    for (const result of body.results ?? []) {
      if (Number.isInteger(result.index) && Number.isFinite(result.relevance_score)) {
        scores.set(result.index, result.relevance_score);
      }
    }
    if (scores.size !== candidates.length) throw new Error("Rerank returned an incomplete result set");
    return candidates.map((candidate, index) => ({ ...candidate, score: scores.get(index) })).sort((a, b) => b.score - a.score);
  }
};
function fuse(lexical, vector, vectorWeight) {
  const fused = /* @__PURE__ */ new Map();
  const add = (chunkId, rank, weight, kind, raw) => {
    const existing = fused.get(chunkId) ?? { chunkId, score: 0, lexicalScore: null, vectorScore: null };
    existing.score += weight / (RRF_K + rank + 1);
    if (kind === "lexical") existing.lexicalScore = raw;
    else existing.vectorScore = raw;
    fused.set(chunkId, existing);
  };
  lexical.forEach((candidate, index) => add(candidate.chunkId, index, 1, "lexical", candidate.score));
  vector.forEach((candidate, index) => add(candidate.chunkId, index, Math.max(0, vectorWeight), "vector", candidate.score));
  return [...fused.values()].sort((a, b) => b.score - a.score);
}

// src/knowledge/acl.ts
var CACHE_MS = 6e4;
var AccessController = class {
  constructor(deps) {
    this.deps = deps;
  }
  cache = /* @__PURE__ */ new Map();
  /** Drop cached decisions (base visibility or ACL source changed). */
  clear() {
    this.cache.clear();
  }
  /** Resolve which of `documentIds` the user may read. */
  async allowed(user, documentIds) {
    const config = this.deps.config();
    if (config.authMode !== "ad") return new Set(documentIds);
    const allowed = /* @__PURE__ */ new Set();
    const probes = [];
    const sharepointDocs = [];
    for (const docId of documentIds) {
      const cached = this.cache.get(`${user.id}:${docId}`);
      if (cached && cached.until > Date.now()) {
        if (cached.allowed) allowed.add(docId);
        continue;
      }
      const doc = this.deps.store.getDocument(docId);
      if (!doc) continue;
      const base = this.deps.store.getBase(doc.baseId);
      if (!base) continue;
      if (base.config.shared === true) {
        allowed.add(docId);
        continue;
      }
      if (base.kind === "folder" && base.source?.kind === "folder") {
        const smb = base.source.smb;
        if (!smb) {
          allowed.add(docId);
          continue;
        }
        const parts = [...splitPath(smb.prefix), ...splitPath(doc.relPath)];
        probes.push({ docId, sha256: doc.sha256, probe: { server: smb.server, share: smb.share, parts, directory: false, digest: doc.sha256 } });
      } else if (base.kind === "sharepoint") {
        sharepointDocs.push(docId);
      } else {
        allowed.add(docId);
      }
    }
    if (probes.length) {
      const ad = this.deps.ad();
      if (!ad) throw new Error("Active Directory backend is not configured");
      let ticket;
      try {
        ticket = ticketFor(user);
      } catch {
        return /* @__PURE__ */ new Set();
      }
      let results;
      try {
        results = await ad.checkAccess(ticket, probes.map((entry) => entry.probe));
      } catch {
        results = probes.map(() => false);
      }
      results.forEach((granted, index) => {
        const entry = probes[index];
        this.remember(user.id, entry.docId, granted);
        if (granted) allowed.add(entry.docId);
      });
    }
    if (sharepointDocs.length) {
      const groups = new Set(user.groups.map((group) => group.toLowerCase()));
      if (this.deps.entraGroups) {
        try {
          for (const group of await this.deps.entraGroups(user)) groups.add(group.toLowerCase());
        } catch {
        }
      }
      for (const docId of sharepointDocs) {
        const entries = this.deps.store.aclForDocument(docId);
        const granted = entries.some((entry) => {
          if (!["read", "write", "full"].includes(entry.permission)) return false;
          return entry.kind === "user" ? entry.principal.toLowerCase() === user.id.toLowerCase() : groups.has(entry.principal.toLowerCase());
        });
        this.remember(user.id, docId, granted);
        if (granted) allowed.add(docId);
      }
    }
    return allowed;
  }
  remember(userId, docId, allowed) {
    this.cache.set(`${userId}:${docId}`, { allowed, until: Date.now() + CACHE_MS });
    if (this.cache.size > 2e4) {
      const cutoff = Date.now() + CACHE_MS;
      for (const [key, value] of this.cache) if (value.until < cutoff) this.cache.delete(key);
    }
  }
};
var tickets = /* @__PURE__ */ new Map();
function setTicket(userId, token) {
  tickets.set(userId, token);
}
function ticketFor(user) {
  const ticket = tickets.get(user.id);
  if (!ticket) throw new Error("Your domain session has no ticket; sign in again");
  return ticket;
}
function clearTicket(userId) {
  tickets.delete(userId);
}
function splitPath(value) {
  return (value ?? "").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
}

// src/knowledge/auth/local.ts
import { randomBytes as randomBytes3, scryptSync, timingSafeEqual } from "node:crypto";
var PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };
function hashPassword(password) {
  if (password.length < 10) throw new Error("The admin password must be at least 10 characters");
  const salt = randomBytes3(16);
  const hash = scryptSync(password, salt, PARAMS.keylen, { N: PARAMS.N, r: PARAMS.r, p: PARAMS.p });
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}
function verifyPassword(password, stored) {
  try {
    const [scheme, N, r, p, salt, hash] = stored.split("$");
    if (scheme !== "scrypt" || !salt || !hash) return false;
    const expected = Buffer.from(hash, "base64url");
    const actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p)
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// src/knowledge/auth/policy.ts
import { readFile as readFile3 } from "node:fs/promises";
var EMPTY_POLICY = { read: [], settings: [], sync: [], models: [], policy: [] };
async function loadPolicy(path) {
  if (!path) return EMPTY_POLICY;
  let raw;
  try {
    raw = JSON.parse(await readFile3(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read the group policy file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const record = (value) => Array.isArray(value) ? value.filter((entry) => typeof entry === "string" && entry.trim() !== "") : [];
  const object = typeof raw === "object" && raw !== null ? raw : {};
  return {
    read: record(object.read),
    settings: record(object.settings),
    sync: record(object.sync),
    models: record(object.models),
    policy: record(object.policy)
  };
}
function permissionsFor(groups, policy) {
  const held = new Set(groups.map((group) => group.toLowerCase()));
  const granted = [];
  for (const action of ["read", "settings", "sync", "models", "policy"]) {
    if (policy[action].some((group) => held.has(group.toLowerCase()))) granted.push(action);
  }
  return granted;
}

// src/knowledge/auth/ad.ts
import { spawn as spawn2 } from "node:child_process";
import { existsSync as existsSync2 } from "node:fs";
import { mkdtemp as mkdtemp2, readFile as readFile4, rm as rm2 } from "node:fs/promises";
import { tmpdir as tmpdir2 } from "node:os";
import { dirname, join as join5 } from "node:path";
import { fileURLToPath } from "node:url";
var WORKER_DEFAULT = join5(packageRoot(), "src", "runtime", "ad", "check_access.py");
function packageRoot() {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync2(join5(directory, "package.json"))) return directory;
    directory = dirname(directory);
  }
  return process.cwd();
}
var SambaAdBackend = class {
  constructor(options) {
    this.options = options;
  }
  async login(username, password) {
    const [account, realm] = username.split("@");
    if (!account || !/^[a-z0-9_][a-z0-9_. '\-]{0,63}$/i.test(account)) throw new Error("Enter your domain username");
    if (!password || password.length > 1024 || /[\r\n\0]/.test(password)) throw new Error("Enter your domain password");
    if (realm && realm.toUpperCase() !== this.options.realm.toUpperCase()) throw new Error("The domain does not match this reader");
    const principal = `${account}@${this.options.realm.toUpperCase()}`;
    const dir = await mkdtemp2(join5(tmpdir2(), "kb-ad-"));
    const ticket = join5(dir, "ticket");
    try {
      await run(this.options.kinitPath ?? "/usr/bin/kinit", ["-F", "-P", "-l", "10m", principal], password + "\n", ticket, this.options.timeoutMs ?? 15e3);
      return { principal, ticket };
    } catch {
      await rm2(dir, { recursive: true, force: true });
      throw new Error("Domain sign-in failed");
    }
  }
  async groups(ticket) {
    const output = await run(this.python(), [this.worker()], JSON.stringify({
      action: "groups",
      dc: this.options.domainController,
      groups: this.options.policyGroups
    }), ticket, this.options.timeoutMs ?? 2e4);
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed.groups)) throw new Error("Group lookup returned no groups");
    return parsed.groups.filter((group) => typeof group === "string");
  }
  async checkAccess(ticket, probes) {
    if (!probes.length) return [];
    const results = [];
    for (let offset = 0; offset < probes.length; offset += 64) {
      const batch = probes.slice(offset, offset + 64);
      const output = await run(this.python(), [this.worker()], JSON.stringify({ action: "access", items: batch }), ticket, this.options.timeoutMs ?? 9e4);
      const parsed = JSON.parse(output);
      if (!Array.isArray(parsed.allowed) || parsed.allowed.length !== batch.length) throw new Error("SMB access check returned an incomplete result");
      results.push(...parsed.allowed.map(Boolean));
    }
    return results;
  }
  async dispose(ticket) {
    const directory = dirname(ticket);
    if (directory.includes("kb-ad-")) await rm2(directory, { recursive: true, force: true });
  }
  python() {
    return this.options.pythonPath ?? "/usr/bin/python3";
  }
  worker() {
    return this.options.workerPath ?? WORKER_DEFAULT;
  }
};
var MockAdBackend = class _MockAdBackend {
  users = /* @__PURE__ */ new Map();
  static async load(file) {
    const raw = JSON.parse(await readFile4(file, "utf8"));
    const backend = new _MockAdBackend();
    for (const [account, user] of Object.entries(raw.users ?? {})) {
      if (!user || typeof user.password !== "string") continue;
      backend.users.set(account.toLowerCase(), {
        password: user.password,
        groups: Array.isArray(user.groups) ? user.groups : [],
        paths: Array.isArray(user.paths) ? user.paths : []
      });
    }
    return backend;
  }
  async login(username, password) {
    const account = username.toLowerCase();
    const user = this.users.get(account);
    if (!user || user.password !== password) throw new Error("Domain sign-in failed");
    return { principal: account, ticket: `mock:${account}` };
  }
  async groups(ticket) {
    const user = this.userFor(ticket);
    return user ? [...user.groups] : [];
  }
  async checkAccess(ticket, probes) {
    const user = this.userFor(ticket);
    if (!user) return probes.map(() => false);
    return probes.map((probe) => {
      const path = probe.parts.join("/");
      return user.paths.some((pattern) => globMatch(pattern, path));
    });
  }
  async dispose() {
  }
  userFor(ticket) {
    return ticket.startsWith("mock:") ? this.users.get(ticket.slice(5)) : void 0;
  }
};
function globMatch(pattern, path) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(path);
}
function run(command, args, input, ticket, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn2(command, args, {
      env: { ...process.env, KRB5CCNAME: `FILE:${ticket}` },
      stdio: ["pipe", "pipe", "ignore"]
    });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    timer.unref();
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.setEncoding("utf8").on("data", (part) => {
      output += part;
      if (output.length > 1e6) child.kill("SIGKILL");
    });
    child.stdin.on("error", () => void 0);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`${dirname(command).split("/").pop()} exited with code ${code}`));
    });
    child.stdin.end(input);
  });
}

// src/knowledge/sources/folders.ts
import { lstat, readdir as readdir3, realpath } from "node:fs/promises";
import { join as join6, relative, sep } from "node:path";
var SKIP_DIRS = /* @__PURE__ */ new Set([".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv", ".cache"]);
var MAX_FILES = 1e5;
var FolderSource = class {
  constructor(store, ingestor) {
    this.store = store;
    this.ingestor = ingestor;
  }
  async scan(root) {
    const resolved = await realpath(root);
    const files = [];
    const walk = async (directory) => {
      if (files.length >= MAX_FILES) return;
      let entries;
      try {
        entries = await readdir3(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files.length >= MAX_FILES) return;
        const absPath = join6(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(absPath);
          continue;
        }
        if (!entry.isFile() || !isSupported(entry.name)) continue;
        try {
          const info = await lstat(absPath);
          files.push({
            absPath,
            relPath: relative(resolved, absPath).split(sep).join("/"),
            size: info.size,
            mtime: Math.floor(info.mtimeMs)
          });
        } catch {
        }
      }
    };
    await walk(resolved);
    return files;
  }
  async sync(baseId, root) {
    const report = { created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0, items: [] };
    const files = await this.scan(root);
    const seen = /* @__PURE__ */ new Set();
    const existing = new Map(this.store.listDocuments(baseId).map((doc) => [doc.relPath, doc]));
    for (const file of files) {
      seen.add(file.relPath);
      const current = existing.get(file.relPath);
      if (current && current.status === "ready" && current.size === file.size && Math.abs(current.mtime - file.mtime) < 1e3) {
        report.unchanged++;
        continue;
      }
      const result = await this.ingestor.ingestPath(baseId, file.absPath, file.relPath);
      if (result.status === "failed") {
        report.failed++;
        report.items.push({ path: file.relPath, action: "failed", error: result.error });
      } else if (result.status === "unchanged") {
        report.unchanged++;
      } else {
        const action = current ? "updated" : "created";
        report[action]++;
        report.items.push({ path: file.relPath, action });
      }
    }
    for (const doc of existing.values()) {
      if (seen.has(doc.relPath)) continue;
      this.store.deleteDocument(doc.id);
      report.deleted++;
      report.items.push({ path: doc.relPath, action: "deleted" });
    }
    return report;
  }
};

// src/knowledge/sources/sharepoint.ts
var GRAPH = "https://graph.microsoft.com/v1.0";
var GraphClient = class {
  constructor(config, fetchImpl = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }
  cached;
  async token() {
    if (this.cached && this.cached.expiresAt > Date.now() + 6e4) return this.cached.token;
    if (!this.config.tenantId || !this.config.clientId || !this.config.clientSecret) {
      throw new Error("SharePoint is not configured (tenantId, clientId, clientSecret)");
    }
    const tokenUrl = this.config.tokenUrl || `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenantId)}/oauth2/v2.0/token`;
    const response = await this.fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        scope: "https://graph.microsoft.com/.default"
      }).toString()
    });
    if (!response.ok) throw new Error(`SharePoint sign-in failed (${response.status})`);
    const body = await response.json();
    if (!body.access_token) throw new Error("SharePoint sign-in returned no token");
    this.cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1e3 };
    return body.access_token;
  }
  graph() {
    return (this.config.baseUrl || GRAPH).replace(/\/+$/, "");
  }
  async get(path) {
    const token = await this.token();
    const response = await this.fetchImpl(/^https?:\/\//i.test(path) ? path : `${this.graph()}${path}`, {
      headers: { authorization: `Bearer ${token}` }
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Graph ${path} failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    return await response.json();
  }
  async download(itemId, driveId) {
    const token = await this.token();
    const response = await this.fetchImpl(`${this.graph()}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "follow"
    });
    if (!response.ok) throw new Error(`SharePoint download failed (${response.status})`);
    return { data: new Uint8Array(await response.arrayBuffer()), name: itemId };
  }
  /**
   * Resolve a SharePoint site URL or a OneDrive target to its drive.
   * OneDrive targets: a UPN (`alice@contoso.com`) or a personal-site URL
   * (`https://contoso-my.sharepoint.com/personal/alice_contoso_com`).
   */
  async resolveDrive(target) {
    const upn = oneDriveUpn(target);
    if (upn) {
      const drive2 = await this.get(`/users/${encodeURIComponent(upn)}/drive`);
      return { siteId: `onedrive:${upn}`, driveId: drive2.id, oneDrive: true };
    }
    const url = new URL(target);
    const sitePath = url.pathname.replace(/\/+$/, "");
    const site = await this.get(`/sites/${encodeURIComponent(url.hostname)}:${sitePath || "/"}:/`);
    const drive = await this.get(`/sites/${encodeURIComponent(site.id)}/drive`);
    return { siteId: site.id, driveId: drive.id };
  }
};
async function syncSharePoint(store, ingestor, baseId, source, client) {
  const report = { created: 0, updated: 0, deleted: 0, failed: 0, items: [] };
  const tokenKey = `sp:${baseId}:delta`;
  const storedToken = store.getMeta(tokenKey);
  let path = `/drives/${encodeURIComponent(source.driveId)}/root/delta${storedToken ? `?token=${encodeURIComponent(storedToken)}` : ""}`;
  let deltaLink;
  while (path) {
    const page = await client.get(path);
    for (const item of page.value ?? []) {
      const relPath = relPathOf(item);
      if (!relPath) continue;
      if (item.deleted) {
        const doc = store.findDocument(baseId, relPath);
        if (doc) {
          store.deleteDocument(doc.id);
          report.deleted++;
          report.items.push({ path: relPath, action: "deleted" });
        }
        continue;
      }
      if (item.folder || !item.file || !item.name || !isSupported(item.name)) continue;
      try {
        const download = await client.download(item.id, source.driveId);
        const result = await ingestor.ingestUpload(baseId, item.name, download.data);
        const doc = store.getDocument(result.documentId);
        if (doc) {
          const permissions = await client.get(
            `/drives/${encodeURIComponent(source.driveId)}/items/${encodeURIComponent(item.id)}/permissions`
          );
          store.replaceAcl(doc.id, aclEntries(permissions.value ?? []));
        }
        if (result.status === "failed") {
          report.failed++;
          report.items.push({ path: relPath, action: "failed", error: result.error });
        } else {
          const action = result.status === "unchanged" ? "unchanged" : "created";
          if (action === "created") report.created++;
          report.items.push({ path: relPath, action });
        }
      } catch (error) {
        report.failed++;
        report.items.push({ path: relPath, action: "failed", error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (page.nextLink) {
      path = page.nextLink;
    } else {
      deltaLink = page.deltaLink;
      path = "";
    }
  }
  if (deltaLink) {
    const token = new URL(deltaLink).searchParams.get("token") ?? new URL(deltaLink).searchParams.get("$deltaToken");
    if (token) store.setMeta(tokenKey, token);
  }
  return report;
}
function oneDriveUpn(target) {
  if (/^[^/@\s]+@[^/@\s]+\.[^/@\s]+$/.test(target)) return target;
  const match = /-my\.sharepoint\.com\/personal\/([^/?#]+)/i.exec(target);
  if (!match) return void 0;
  const tail = match[1].replace(/\/$/, "");
  const parts = tail.split("_");
  if (parts.length < 3) return void 0;
  return `${parts[0]}@${parts.slice(1, -1).join("")}.${parts[parts.length - 1]}`;
}
function relPathOf(item) {
  if (!item.name) return void 0;
  const parent = item.parentReference?.path ?? "";
  const marker = parent.indexOf(":");
  const inner = marker >= 0 ? parent.slice(marker + 1) : parent;
  const clean = inner.replace(/^\/+|\/+$/g, "");
  return clean ? `${clean}/${item.name}` : item.name;
}
function aclEntries(permissions) {
  const entries = [];
  for (const permission of permissions) {
    const role = roleOf(permission.roles ?? []);
    if (!role) continue;
    const identities = [
      ...permission.grantedToIdentitiesV2 ?? [],
      ...permission.grantedToV2 ? [permission.grantedToV2] : []
    ];
    for (const identity of identities) {
      if (identity.user?.id) entries.push({ kind: "user", principal: identity.user.id, permission: role });
      if (identity.group?.id) entries.push({ kind: "group", principal: identity.group.id, permission: role });
    }
  }
  return entries;
}
function roleOf(roles) {
  if (roles.includes("owner") || roles.includes("fullControl")) return "full";
  if (roles.includes("write")) return "write";
  if (roles.includes("read")) return "read";
  return void 0;
}

// src/knowledge/http.ts
var MAX_BODY = 48 * 1024 * 1024;
function knowledgeRoute(service) {
  return {
    kind: "prefix",
    path: "/knowledge",
    handler: (req, res) => {
      void handle(service, req, res);
    }
  };
}
var HttpError = class extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
async function handle(service, req, res) {
  try {
    await service.whenReady();
    const url = new URL(req.url ?? "/", "http://dsh.internal");
    const segments = url.pathname.slice("/knowledge".length).split("/").filter(Boolean).map(decodeURIComponent);
    const method = (req.method ?? "GET").toUpperCase();
    const body = method === "GET" || method === "DELETE" ? {} : await readJson(req);
    if (segments[0] === "auth") {
      if (segments[1] === "login" && method === "POST") {
        return writeJson(res, 200, { ok: true, value: await service.login(req, res, body) });
      }
      if (segments[1] === "logout" && method === "POST") {
        return writeJson(res, 200, { ok: true, value: await service.logout(req, res) });
      }
      if (segments[1] === "status" && method === "GET") {
        return writeJson(res, 200, { ok: true, value: service.authStatus(req) });
      }
    }
    if (segments.length === 1 && segments[0] === "status" && method === "GET") {
      return writeJson(res, 200, { ok: true, value: service.status(req) });
    }
    if (segments.length === 1 && segments[0] === "stats" && method === "GET") {
      service.requirePermission(req, "settings");
      return writeJson(res, 200, { ok: true, value: service.stats() });
    }
    if (segments.length === 1 && segments[0] === "settings") {
      if (method === "GET") {
        if (!service.bootstrapAllowed(req)) service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: service.settings() });
      }
      if (method === "PATCH") {
        service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: await service.updateSettings(req, body) });
      }
    }
    if (segments.length === 1 && segments[0] === "search" && method === "POST") {
      return writeJson(res, 200, { ok: true, value: await service.search(req, "", body) });
    }
    if (segments[0] === "bases") {
      if (segments.length === 1 && method === "GET") {
        return writeJson(res, 200, { ok: true, value: service.listBases(req) });
      }
      if (segments.length === 1 && method === "POST") {
        service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: await service.createBase(req, body) });
      }
      if (segments.length === 2 && method === "DELETE") {
        service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: service.deleteBase(req, segments[1]) });
      }
      if (segments.length === 2 && method === "PATCH") {
        service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: service.updateBase(req, segments[1], body) });
      }
      if (segments.length === 3 && segments[2] === "documents" && method === "GET") {
        return writeJson(res, 200, { ok: true, value: await service.listDocuments(req, segments[1]) });
      }
      if (segments.length === 3 && segments[2] === "import" && method === "POST") {
        service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: await service.importDocument(req, segments[1], body) });
      }
      if (segments.length === 3 && segments[2] === "sync" && method === "POST") {
        service.requirePermission(req, "sync");
        return writeJson(res, 200, { ok: true, value: await service.syncBase(req, segments[1]) });
      }
      if (segments.length === 3 && segments[2] === "search" && method === "POST") {
        return writeJson(res, 200, { ok: true, value: await service.search(req, segments[1], body) });
      }
    }
    if (segments[0] === "documents" && segments.length >= 2) {
      const documentId = segments[1];
      if (segments.length === 2 && method === "GET") {
        return writeJson(res, 200, { ok: true, value: await service.documentViewer(req, documentId) });
      }
      if (segments.length === 3 && segments[2] === "raw" && method === "GET") {
        return await service.sendRaw(req, res, documentId);
      }
      if (segments.length === 3 && segments[2] === "markdown" && method === "GET") {
        return await service.sendMarkdown(req, res, documentId);
      }
      if (segments.length === 3 && segments[2] === "delete" && method === "POST") {
        service.requirePermission(req, "settings");
        return writeJson(res, 200, { ok: true, value: service.deleteDocument(req, documentId) });
      }
    }
    if (segments[0] === "sharepoint" && segments[1] === "resolve" && method === "POST") {
      service.requirePermission(req, "settings");
      return writeJson(res, 200, { ok: true, value: await service.resolveSharePoint(body) });
    }
    throw new HttpError(404, "Not found");
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    writeJson(res, status, {
      ok: false,
      error: { code: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "error", message: errorMessage(error) }
    });
  }
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY) throw new HttpError(413, "Request body is too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
}
function writeJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(payload);
}
function parseCookies(header) {
  const out = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

// src/knowledge/index.ts
var SESSION_COOKIE = "kb_session";
var LOCAL_TTL_MS = 12 * 60 * 6e4;
var KnowledgeService = class extends Service {
  static inject = ["webServer"];
  baseConfig;
  ready;
  resolveReady = () => void 0;
  store;
  ingestor;
  retriever;
  access;
  ocr;
  ad;
  policy = EMPTY_POLICY;
  adConfig;
  folderSource;
  overrides = {};
  syncTimer;
  syncing = /* @__PURE__ */ new Set();
  constructor(ctx, config) {
    super(ctx, "knowledge");
    this.baseConfig = {
      ...DEFAULT_CONFIG,
      ...config,
      sharepoint: { ...DEFAULT_CONFIG.sharepoint, ...config?.sharepoint ?? {} }
    };
    const route = knowledgeRoute(this);
    ctx.effect(() => ctx.webServer.register(route), "knowledge: /knowledge route");
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
  }
  async [Service.init]() {
    try {
      const directory = this.baseConfig.storageDir || join7(dshHome(), "storages", "knowledge-v2");
      this.store = new Store(join7(directory, "knowledge.sqlite"), join7(directory, "raw"));
      this.overrides = await this.loadOverrides();
      await this.configureAuth();
      if (this.config().authMode === "ad") this.store.clearSessions();
      this.ocr = await this.buildOcr();
      this.ctx.effect(() => () => {
        void this.ocr.dispose();
      }, "knowledge: OCR worker");
      this.ingestor = new Ingestor({
        store: this.store,
        configForBase: (baseId) => this.configForBase(baseId),
        ocr: this.ocr
      });
      this.retriever = new Retriever(this.store, () => this.config(), fetch);
      this.folderSource = new FolderSource(this.store, this.ingestor);
      this.access = new AccessController({
        store: this.store,
        ad: () => this.ad,
        config: () => this.config(),
        entraGroups: this.config().sharepoint.clientId ? (user) => this.entraGroups(user) : void 0
      });
      this.startFolderTimer();
    } catch (error) {
      console.error("[dsh-knowledge] initialization failed:", error);
    } finally {
      this.resolveReady();
    }
  }
  async whenReady() {
    await this.ready;
    if (!this.store) throw new HttpError(503, "Knowledge storage is unavailable");
  }
  // ── configuration ───────────────────────────────────────────────────────
  config() {
    return resolveConfig(resolveConfig(this.baseConfig, this.overrides), null);
  }
  configForBase(baseId) {
    const base = this.store.getBase(baseId);
    const baseOverrides = base?.config ?? {};
    return resolveConfig(resolveConfig(this.baseConfig, this.overrides), baseOverrides);
  }
  async loadOverrides() {
    const raw = this.store.getMeta("config:overrides");
    if (!raw) return migrateLegacyConfig();
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  async configureAuth() {
    const config = this.config();
    if (config.authMode !== "ad") {
      this.ad = void 0;
      return;
    }
    if (config.adBackend === "mock" && config.adMockFile) {
      this.ad = void 0;
      this.ad = await MockAdBackend.load(config.adMockFile);
      this.policy = config.adGroupPolicyFile ? await loadPolicy(config.adGroupPolicyFile) : EMPTY_POLICY;
      return;
    }
    const file = config.adConfigPath;
    if (!file) throw new Error('authMode is "ad" but adConfigPath is empty');
    const parsed = JSON.parse(await readFile5(file, "utf8"));
    this.adConfig = parsed;
    this.policy = config.adGroupPolicyFile ? await loadPolicy(config.adGroupPolicyFile) : parsed.groupPolicyFile ? await loadPolicy(parsed.groupPolicyFile) : EMPTY_POLICY;
    this.ad = new SambaAdBackend({
      realm: parsed.realm,
      domainController: parsed.domainController,
      policyGroups: [.../* @__PURE__ */ new Set([...this.policy.read, ...this.policy.settings, ...this.policy.sync, ...this.policy.models, ...this.policy.policy])],
      kinitPath: parsed.kinitPath,
      pythonPath: parsed.pythonPath
    });
  }
  async buildOcr() {
    const config = this.config();
    if (!config.ocrEnabled || config.ocrProvider === "none") return new DisabledOcr();
    if (config.ocrProvider === "external") return new ExternalOcr(config.ocrEndpoint, config.ocrApiKey);
    if (config.ocrProvider === "ovis") {
      const discovered = await discoverOvis(dshHome());
      const python = config.ovisPython || discovered?.python;
      const packageDir = config.ovisPackageDir || discovered?.packageDir;
      const modelDir = config.ovisModelDir || discovered?.modelDir;
      if (python && packageDir && modelDir) {
        const primary = new OvisOcr({
          python,
          packageDir,
          modelDir,
          timeoutMs: Math.max(30, config.ovisTimeoutSeconds) * 1e3,
          startupTimeoutMs: Math.max(30, config.ovisStartupTimeoutSeconds) * 1e3,
          dpi: config.ovisDpi
        });
        const fallback = config.ocrFallback === "external" ? new ExternalOcr(config.ocrEndpoint, config.ocrApiKey) : config.ocrFallback === "tesseract" ? new TesseractOcr(this.modelCacheDir()) : void 0;
        if (!fallback) return primary;
        return new OvisFallbackOcr({
          primary,
          fallback,
          cooldownMs: Math.max(0, config.ocrFallbackCooldownSeconds) * 1e3,
          minFreeMiB: Math.max(0, config.ovisMinFreeMiB)
        });
      }
      console.warn("[dsh-knowledge] OvisOCR3 was selected but no managed install was found; using tesseract");
    }
    return new TesseractOcr(this.modelCacheDir());
  }
  modelCacheDir() {
    const config = this.config();
    return config.localModelCacheDir || join7(dshHome(), "cache", "dsh-knowledge", "local-models");
  }
  startFolderTimer() {
    const seconds = Math.max(10, this.config().folderSyncSeconds);
    this.syncTimer = setInterval(() => {
      const bases = this.store.listBases().filter((base) => base.kind === "folder");
      for (const base of bases) void this.syncFolderQuietly(base.id);
    }, seconds * 1e3);
    this.syncTimer.unref();
  }
  async syncFolderQuietly(baseId) {
    if (this.syncing.has(baseId)) return;
    this.syncing.add(baseId);
    try {
      const base = this.store.getBase(baseId);
      if (base?.source?.kind !== "folder") return;
      await this.folderSource.sync(baseId, base.source.root);
      this.retriever.invalidate(baseId);
    } catch (error) {
      console.error(`[dsh-knowledge] folder sync failed for ${baseId}:`, error);
    } finally {
      this.syncing.delete(baseId);
    }
  }
  // ── auth ────────────────────────────────────────────────────────────────
  user(req) {
    if (this.config().authMode === "none") {
      return { id: "local-admin", name: "Local admin", kind: "local", groups: [], permissions: ["read", "settings", "sync", "models", "policy"] };
    }
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return void 0;
    const session = this.store.getSession(token);
    if (!session) return void 0;
    return { id: session.userId, name: session.name, kind: session.kind, groups: session.groups, permissions: session.permissions };
  }
  authStatus(req) {
    const config = this.config();
    const user = this.user(req);
    return {
      mode: config.authMode,
      signedIn: user !== void 0,
      user: user ? { id: user.id, name: user.name, kind: user.kind, groups: user.groups, permissions: user.permissions } : void 0,
      canConfigure: user ? user.permissions.includes("settings") || user.permissions.includes("policy") : false
    };
  }
  requirePermission(req, permission) {
    const config = this.config();
    const user = this.user(req);
    if (!user) throw new HttpError(401, "Sign in to continue");
    if (config.authMode === "none") return user;
    if (!user.permissions.includes(permission)) throw new HttpError(403, `Your account lacks the "${permission}" permission`);
    return user;
  }
  requireRead(req) {
    const config = this.config();
    const user = this.user(req);
    if (!user) throw new HttpError(401, "Sign in to continue");
    if (config.authMode !== "none" && !user.permissions.includes("read")) {
      throw new HttpError(403, "Your account is not in a reading group");
    }
    return user;
  }
  async login(req, res, body) {
    const config = this.config();
    if (config.authMode === "none") throw new HttpError(400, "Authentication is disabled");
    const password = String(body.password ?? "");
    const username = String(body.username ?? "");
    let user;
    if (config.authMode === "local") {
      const stored = this.store.getMeta("admin:hash");
      if (!stored) throw new HttpError(401, "No admin password is configured yet");
      if (!verifyPassword(password, stored)) throw new HttpError(401, "Incorrect password");
      user = { id: "local-admin", name: "Local admin", kind: "local", groups: [], permissions: ["read", "settings", "sync", "models", "policy"] };
    } else {
      if (!this.ad) throw new HttpError(503, "Active Directory is not available");
      const { principal, ticket } = await this.ad.login(username, password);
      const groups = await this.ad.groups(ticket);
      const permissions = permissionsFor(groups, this.policy);
      if (!permissions.length) {
        await this.ad.dispose(ticket);
        throw new HttpError(403, "Your account is not in a knowledge group");
      }
      user = { id: principal, name: principal, kind: "ad", groups, permissions };
      setTicket(user.id, ticket);
    }
    const ttl = config.authMode === "ad" ? Math.max(1, Number(this.adConfig?.sessionMinutes ?? 10)) * 6e4 : LOCAL_TTL_MS;
    const token = this.store.createSession({ id: user.id, name: user.name, kind: user.kind, groups: user.groups, permissions: user.permissions }, ttl);
    this.store.audit(user.id, "sign-in", { mode: config.authMode });
    res.setHeader("set-cookie", `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1e3)}`);
    const login = {
      mode: config.authMode,
      signedIn: true,
      user: { id: user.id, name: user.name, kind: user.kind, groups: user.groups, permissions: user.permissions },
      canConfigure: user.permissions.includes("settings") || user.permissions.includes("policy")
    };
    return login;
  }
  /** True when no admin password exists yet and the first one may be set. */
  bootstrapAllowed(req) {
    return this.config().authMode === "local" && this.store.getMeta("admin:hash") === void 0 && this.user(req) === void 0;
  }
  async logout(req, res) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) {
      const session = this.store.getSession(token);
      if (session?.kind === "ad" && this.ad) {
        clearTicket(session.userId);
      }
      this.store.deleteSession(token);
    }
    res.setHeader("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { signedOut: true };
  }
  async entraGroups(user) {
    const config = this.config();
    if (!config.sharepoint.clientId) return [];
    const client = new GraphClient(config.sharepoint);
    const profile = await client.get(`/users/${encodeURIComponent(user.id)}?$select=id`);
    if (!profile.id) return [];
    const membership = await client.get(`/users/${encodeURIComponent(profile.id)}/transitiveMemberOf/microsoft.graph.group?$select=id`);
    return (membership.value ?? []).map((group) => group.id);
  }
  // ── status & settings ───────────────────────────────────────────────────
  status(req) {
    return { version: "2.0.0", auth: this.authStatus(req), stats: this.store.stats() };
  }
  stats() {
    return this.store.stats();
  }
  settings() {
    const config = this.config();
    const redacted = { ...config };
    redacted.embeddingApiKey = config.embeddingApiKey ? "\u2022\u2022\u2022\u2022" : "";
    redacted.rerankApiKey = config.rerankApiKey ? "\u2022\u2022\u2022\u2022" : "";
    redacted.sharepoint = { ...config.sharepoint, clientSecret: config.sharepoint.clientSecret ? "\u2022\u2022\u2022\u2022" : "" };
    delete redacted.adMockFile;
    return {
      ...redacted,
      admin: { hasPassword: this.store.getMeta("admin:hash") !== void 0 },
      runtimeStorage: this.baseConfig.storageDir || join7(dshHome(), "storages", "knowledge-v2")
    };
  }
  async updateSettings(req, body) {
    const current = this.config();
    const bootstrap = !this.store.getMeta("admin:hash") && current.authMode === "local";
    if (!this.user(req) && !bootstrap) throw new HttpError(401, "Sign in to continue");
    const next = { ...this.overrides };
    const numberFields = ["chunkSize", "chunkOverlap", "topK", "embeddingBatchSize", "similarityThreshold", "rrfVectorWeight", "folderSyncSeconds", "ocrMinTextChars", "ovisTimeoutSeconds", "ovisDpi", "ovisStartupTimeoutSeconds", "ovisMinFreeMiB", "ocrFallbackCooldownSeconds"];
    for (const field of numberFields) {
      if (typeof body[field] === "number" && Number.isFinite(body[field])) next[field] = body[field];
    }
    const stringFields = ["embeddingBaseUrl", "embeddingModel", "embeddingApiKey", "rerankModel", "rerankBaseUrl", "rerankApiKey", "ocrProvider", "ocrEndpoint", "ocrApiKey", "ocrLanguage", "searchMode", "aclMode", "authMode", "adBackend", "adMockFile", "adConfigPath", "adGroupPolicyFile", "ovisPython", "ovisPackageDir", "ovisModelDir", "ocrFallback"];
    for (const field of stringFields) {
      if (typeof body[field] === "string") next[field] = body[field];
    }
    const booleanFields = ["keepInternalMarkdown", "ocrEnabled"];
    for (const field of booleanFields) {
      if (typeof body[field] === "boolean") next[field] = body[field];
    }
    if (body.sharepoint && typeof body.sharepoint === "object") {
      const sp = body.sharepoint;
      next.sharepoint = {
        tenantId: typeof sp.tenantId === "string" ? sp.tenantId : current.sharepoint.tenantId,
        clientId: typeof sp.clientId === "string" ? sp.clientId : current.sharepoint.clientId,
        clientSecret: typeof sp.clientSecret === "string" && sp.clientSecret !== "\u2022\u2022\u2022\u2022" ? sp.clientSecret : current.sharepoint.clientSecret,
        baseUrl: typeof sp.baseUrl === "string" ? sp.baseUrl : current.sharepoint.baseUrl,
        tokenUrl: typeof sp.tokenUrl === "string" ? sp.tokenUrl : current.sharepoint.tokenUrl
      };
    }
    if (typeof body.adminPassword === "string" && body.adminPassword) {
      this.store.setMeta("admin:hash", hashPassword(body.adminPassword));
      if (!next.authMode && current.authMode === "none") next.authMode = "local";
    }
    const modeChanged = (next.authMode ?? current.authMode) !== current.authMode;
    const previous = this.overrides;
    this.overrides = next;
    try {
      await this.configureAuth();
    } catch (error) {
      this.overrides = previous;
      await this.configureAuth().catch(() => void 0);
      throw error;
    }
    this.store.setMeta("config:overrides", JSON.stringify(next));
    if (modeChanged) {
      this.store.clearSessions();
      this.store.audit("system", "auth-mode-change", { mode: next.authMode });
    }
    this.ocr = await this.buildOcr();
    if (this.ingestor) {
      this.ingestor = new Ingestor({ store: this.store, configForBase: (baseId) => this.configForBase(baseId), ocr: this.ocr });
    }
    this.store.audit(this.user(req)?.id ?? "bootstrap", "settings-update");
    return this.settings();
  }
  // ── bases & documents ───────────────────────────────────────────────────
  listBases(req) {
    this.requireRead(req);
    return this.store.listBases();
  }
  async createBase(req, body) {
    const name = String(body.name ?? "").trim();
    if (!name || name.length > 120) throw new HttpError(400, "A base name is required (max 120 characters)");
    const kind = body.kind === "folder" || body.kind === "sharepoint" ? body.kind : "internal";
    let source = null;
    const rawSource = body.source;
    if (kind === "folder") {
      const root = String(rawSource?.root ?? "").trim();
      if (!root) throw new HttpError(400, "A folder path is required");
      const info = await stat(root).catch(() => void 0);
      if (!info?.isDirectory()) throw new HttpError(400, "The folder path is not a readable directory");
      const smbRaw = rawSource?.smb;
      const smb = smbRaw && typeof smbRaw.server === "string" && typeof smbRaw.share === "string" ? { server: smbRaw.server, share: smbRaw.share, prefix: String(smbRaw.prefix ?? "") } : void 0;
      source = { kind: "folder", root, smb };
    } else if (kind === "sharepoint") {
      const siteId = String(rawSource?.siteId ?? "");
      const driveId = String(rawSource?.driveId ?? "");
      if (!siteId || !driveId) throw new HttpError(400, "SharePoint bases need a site id and drive id (resolve a site URL first)");
      source = { kind: "sharepoint", siteId, driveId, siteUrl: typeof rawSource?.siteUrl === "string" ? rawSource.siteUrl : void 0 };
    }
    const shared = body.shared === true;
    const base = this.store.createBase(name, kind, source, shared ? { shared: true } : {});
    if (kind === "folder") void this.syncFolderQuietly(base.id);
    this.store.audit(this.user(req)?.id ?? "local", "base-create", { name, kind });
    return this.store.listBases().find((candidate) => candidate.id === base.id);
  }
  deleteBase(req, baseId) {
    const base = this.store.getBase(baseId);
    if (!base) throw new HttpError(404, "Base not found");
    this.store.deleteBase(baseId);
    this.retriever.invalidate(baseId);
    this.store.audit(this.user(req)?.id ?? "local", "base-delete", { baseId });
    return { deleted: true };
  }
  updateBase(req, baseId, body) {
    const base = this.store.getBase(baseId);
    if (!base) throw new HttpError(404, "Base not found");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : base.name;
    const config = { ...base.config };
    if (typeof body.shared === "boolean") {
      if (body.shared) config.shared = true;
      else delete config.shared;
    }
    this.store.updateBase(baseId, { name, config });
    this.access.clear();
    this.store.audit(this.user(req)?.id ?? "local", "base-update", { baseId, shared: config.shared === true });
    return this.store.listBases().find((candidate) => candidate.id === baseId);
  }
  async listDocuments(req, baseId) {
    const user = this.requireRead(req);
    if (!this.store.getBase(baseId)) throw new HttpError(404, "Base not found");
    const documents = this.store.listDocuments(baseId);
    if (this.config().authMode !== "ad") return documents;
    const allowed = await this.access.allowed(user, documents.map((doc) => doc.id));
    return documents.filter((doc) => allowed.has(doc.id));
  }
  async importDocument(req, baseId, body) {
    const base = this.store.getBase(baseId);
    if (!base) throw new HttpError(404, "Base not found");
    this.retriever.invalidate(baseId);
    if (typeof body.path === "string" && body.path) {
      const info = await stat(body.path).catch(() => void 0);
      if (!info?.isFile()) throw new HttpError(400, "The import path is not a file");
      const report2 = await this.ingestor.ingestPath(baseId, body.path, String(body.name ?? body.path.split(/[\\/]/).pop()));
      this.store.audit(this.user(req)?.id ?? "local", "import-path", { baseId, path: body.path });
      return report2;
    }
    const name = String(body.name ?? "").trim();
    const data = typeof body.data === "string" ? body.data : "";
    if (!name || !data) throw new HttpError(400, "Provide a file name and base64 data, or a path");
    const buffer = Buffer.from(data, "base64");
    if (!buffer.length) throw new HttpError(400, "The uploaded file is empty");
    if (buffer.length > 32 * 1024 * 1024) throw new HttpError(413, "Files larger than 32 MB are not supported");
    const report = await this.ingestor.ingestUpload(baseId, name, buffer);
    this.store.audit(this.user(req)?.id ?? "local", "import-upload", { baseId, name, status: report.status });
    return report;
  }
  deleteDocument(req, documentId) {
    const doc = this.store.getDocument(documentId);
    if (!doc) throw new HttpError(404, "Document not found");
    this.store.deleteDocument(documentId);
    this.retriever.invalidate(doc.baseId);
    return { deleted: true };
  }
  async syncBase(req, baseId) {
    const base = this.store.getBase(baseId);
    if (!base) throw new HttpError(404, "Base not found");
    if (base.source?.kind === "folder") {
      const report = await this.folderSource.sync(baseId, base.source.root);
      this.retriever.invalidate(baseId);
      return report;
    }
    if (base.source?.kind === "sharepoint") {
      const config = this.config();
      const client = new GraphClient(config.sharepoint);
      const report = await syncSharePoint(this.store, this.ingestor, baseId, base.source, client);
      this.retriever.invalidate(baseId);
      return report;
    }
    throw new HttpError(400, "Internal bases import files directly; there is nothing to sync");
  }
  // ── search & reading ────────────────────────────────────────────────────
  async search(req, baseId, body) {
    const user = this.requireRead(req);
    const query = String(body.query ?? "").trim();
    if (!query) throw new HttpError(400, "A query is required");
    const config = this.config();
    const topK = Math.min(50, Math.max(1, Number(body.topK ?? config.topK)));
    const baseIds = baseId ? [baseId] : this.store.listBases().map((base) => base.id);
    if (baseId && !this.store.getBase(baseId)) throw new HttpError(404, "Base not found");
    const requested = typeof body.mode === "string" ? body.mode : config.searchMode;
    const mode = requested === "lexical" || requested === "vector" || requested === "hybrid" ? requested : "auto";
    const response = await this.retriever.search(
      { query, baseIds, topK, mode, aclMode: config.aclMode },
      config.authMode === "ad" ? async (documentIds) => this.access.allowed(user, documentIds) : void 0
    );
    this.store.audit(user.id, "search", { query: query.slice(0, 200), hits: response.hits.length });
    return response;
  }
  async documentViewer(req, documentId) {
    const user = this.requireRead(req);
    const doc = this.store.getDocument(documentId);
    if (!doc) throw new HttpError(404, "Document not found");
    if (this.config().authMode === "ad") {
      const allowed = await this.access.allowed(user, [documentId]);
      if (!allowed.has(documentId)) throw new HttpError(403, "You do not have access to this document");
    }
    const markdown = this.store.getMarkdown(documentId);
    return {
      document: {
        id: doc.id,
        baseId: doc.baseId,
        title: doc.title,
        relPath: doc.relPath,
        mime: doc.mime,
        status: doc.status,
        pages: doc.pages,
        chunks: doc.chunkCount,
        revision: doc.revision
      },
      markdown: markdown?.markdown ?? "",
      revision: markdown?.revision ?? doc.revision,
      chunks: this.store.chunksForDocument(documentId).map((chunk) => ({
        id: chunk.id,
        index: chunk.index,
        heading: chunk.heading,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        sha256: chunk.sha256
      }))
    };
  }
  async sendRaw(req, res, documentId) {
    const doc = this.store.getDocument(documentId);
    if (!doc) throw new HttpError(404, "Document not found");
    if (this.config().authMode === "ad") {
      const user = this.requireRead(req);
      const allowed = await this.access.allowed(user, [documentId]);
      if (!allowed.has(documentId)) throw new HttpError(403, "You do not have access to this document");
    }
    const base = this.store.getBase(doc.baseId);
    let data;
    if (base?.source?.kind === "folder") {
      try {
        data = new Uint8Array(await readFile5(join7(base.source.root, doc.relPath)));
      } catch {
        data = void 0;
      }
    }
    if (!data) {
      const path = await this.ingestor.rawPath(documentId);
      if (path) data = new Uint8Array(await readFile5(path));
    }
    if (!data) throw new HttpError(404, "The original source is not available");
    res.writeHead(200, {
      "content-type": doc.mime || "application/octet-stream",
      "content-length": data.byteLength,
      "content-disposition": `inline; filename="${encodeURIComponent(doc.title)}"`,
      "cache-control": "no-store"
    });
    res.end(Buffer.from(data));
  }
  async sendMarkdown(req, res, documentId) {
    const view = await this.documentViewer(req, documentId);
    const markdown = String(view.markdown ?? "");
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" });
    res.end(markdown);
  }
  // ── tool surface (runs inside this Harness, owner-scoped) ───────────────
  async toolSearch(query, baseId, topK) {
    const config = this.config();
    const baseIds = baseId ? [baseId] : this.store.listBases().map((base) => base.id);
    return this.retriever.search({
      query,
      baseIds,
      topK: Math.min(50, Math.max(1, topK ?? config.topK)),
      mode: "auto"
    });
  }
  toolListBases() {
    return this.store.listBases();
  }
  async toolRead(citation, offset = 0) {
    const url = new URL(citation, "http://dsh.internal");
    const match = /^\/knowledge\/documents\/([^/]+)\/markdown\/[^/]+$/.exec(url.pathname);
    if (!match) throw new Error("Use a citation produced by knowledge_search");
    const documentId = decodeURIComponent(match[1]);
    const document = this.store.getDocument(documentId);
    if (!document) throw new Error("The cited document no longer exists");
    const markdown = this.store.getMarkdown(documentId)?.markdown ?? "";
    const chunkId = url.searchParams.get("chunk");
    if (chunkId) {
      const chunk = this.store.getChunk(chunkId);
      if (chunk) {
        const from2 = Math.max(0, chunk.charStart - 400);
        return markdown.slice(from2, Math.min(markdown.length, chunk.charEnd + 1200));
      }
    }
    const from = Math.max(0, Math.trunc(offset));
    return markdown.slice(from, from + 16e3);
  }
  async resolveSharePoint(body) {
    const siteUrl = String(body.siteUrl ?? "");
    if (!siteUrl) throw new HttpError(400, "Enter a SharePoint site URL");
    const client = new GraphClient(this.config().sharepoint);
    return client.resolveDrive(siteUrl);
  }
};
var SERVICE_NAME = "knowledge";
var index_default = KnowledgeService;
export {
  HttpError,
  KnowledgeService,
  SERVICE_NAME,
  index_default as default
};
//# sourceMappingURL=index.js.map
