import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import { type BestScores, cosineFloat32 } from './vector-cache.js'
import { BLOCK_ROWS, collectCandidates, MAX_DIMENSIONS, packPage } from './vector-quantization.js'

// Adapted from Soren-ABT/dsh-knowledge, src/knowledge/vector-pages.ts (6be6916).
// RC2 groups pages by document as well, so visibility is checked before
// counting or ranking. Its build marker is independent of the upstream one.
const CURSOR = 'vector_doc_int8_v2'
const BLOCKS_PER_STEP = 4
const cursor = (db: DatabaseSync) => db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(CURSOR)?.value
const dirty = (db: DatabaseSync) => db.prepare('SELECT block FROM vector_dirty_v2 ORDER BY block LIMIT 1').get()?.block

/** Only derived data changes. Triggers use plain SQLite so an edit from an
 * older writer, including the fts_rowid assignment inside chunk_ai, removes
 * the old page in the very transaction that changes the source. */
function initialize(db: DatabaseSync): void {
  const invalidate = (seq: string) => {
    const block = `((${seq}) - 1) / ${BLOCK_ROWS}`
    return `
      DELETE FROM vector_page_v2 WHERE block = ${block};
      INSERT INTO vector_dirty_v2(block) SELECT ${block}
        WHERE (${seq}) IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vector_dirty_v2 WHERE block = ${block});
    `
  }
  db.exec(`
    DROP TRIGGER IF EXISTS vector_update_v2;
    DROP TRIGGER IF EXISTS vector_delete_v2;
    DROP TRIGGER IF EXISTS vector_replace_v2;
    DROP TABLE IF EXISTS vector_dirty_v2;
    DROP TABLE IF EXISTS vector_page_v2;
    DELETE FROM chunk_meta WHERE key = 'vector_int8_v2';
    CREATE TABLE vector_page_v2 (
      block INTEGER NOT NULL, base_id TEXT NOT NULL, doc_id TEXT NOT NULL, embedding_model TEXT,
      dimensions INTEGER NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, checksum INTEGER NOT NULL
    );
    CREATE INDEX vector_page_scope_v2 ON vector_page_v2(base_id, block);
    CREATE INDEX vector_page_block_v2 ON vector_page_v2(block);
    CREATE TABLE vector_dirty_v2(block INTEGER PRIMARY KEY);
    CREATE TRIGGER vector_update_v2 AFTER UPDATE OF fts_rowid, embedding, base_id, doc_id, embedding_model ON chunk
    WHEN OLD.embedding IS NOT NULL OR NEW.embedding IS NOT NULL BEGIN
      ${invalidate('OLD.fts_rowid')}
      ${invalidate('NEW.fts_rowid')}
    END;
    CREATE TRIGGER vector_delete_v2 AFTER DELETE ON chunk WHEN OLD.embedding IS NOT NULL BEGIN
      ${invalidate('OLD.fts_rowid')}
    END;
    -- REPLACE may omit the DELETE trigger. Invalidate the previous key too.
    CREATE TRIGGER vector_replace_v2 BEFORE INSERT ON chunk
    WHEN EXISTS(SELECT 1 FROM chunk WHERE chunk_id = NEW.chunk_id AND embedding IS NOT NULL) BEGIN
      ${invalidate('SELECT fts_rowid FROM chunk WHERE chunk_id = NEW.chunk_id')}
    END;
  `)
  db.prepare('INSERT INTO chunk_meta(key, value) VALUES(?, ?)').run(CURSOR, '0')
}

interface Source {
  seq: number
  base: string
  doc: string
  model: string | null
  dimensions: number
  blob: Uint8Array
}

function repack(db: DatabaseSync, first: number, last: number): void {
  db.prepare('DELETE FROM vector_page_v2 WHERE block BETWEEN ? AND ?').run(first, last)
  const rows = db.prepare(`
    SELECT fts_rowid AS seq, base_id AS base, doc_id AS doc, embedding_model AS model,
      length(embedding) / 4 AS dimensions,
      CASE WHEN length(embedding) <= ${MAX_DIMENSIONS * 4} THEN embedding ELSE x'' END AS blob
    FROM chunk INDEXED BY chunk_fts_rowid_uniq
    WHERE fts_rowid > ? AND fts_rowid <= ? AND embedding IS NOT NULL
    ORDER BY fts_rowid
  `).all(first * BLOCK_ROWS, (last + 1) * BLOCK_ROWS) as unknown as Source[]
  const groups = new Map<string, Source[]>()
  for (const row of rows) {
    const key = JSON.stringify([Math.floor((row.seq - 1) / BLOCK_ROWS), row.base, row.doc, row.model, row.dimensions])
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  const insert = db.prepare('INSERT INTO vector_page_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const group of groups.values()) {
    const { seq, base, doc, model, dimensions } = group[0]
    // Even a mismatched width contributes to totals for unlabeled queries.
    // Keep offsets only for vectors wider than the page scorer supports.
    const data = packPage(group, dimensions > MAX_DIMENSIONS ? 0 : dimensions)
    insert.run(Math.floor((seq - 1) / BLOCK_ROWS), base, doc, model, dimensions, group.length, data, crc32(data))
  }
  db.prepare('DELETE FROM vector_dirty_v2 WHERE block BETWEEN ? AND ?').run(first, last)
}

/** Every step advances the durable cursor or repairs invalidated pages.
 * Never hold a cursor or write transaction across an event-loop turn.
 * Seeking the next live stable key skips gaps left by deleted generations. */
function step(db: DatabaseSync): boolean {
  if (cursor(db) === '-1' && dirty(db) === undefined) return true
  db.exec('BEGIN IMMEDIATE')
  try {
    if (cursor(db) === undefined) initialize(db)
    const next = Number(cursor(db))
    if (next >= 0) {
      const seq = db.prepare('SELECT min(fts_rowid) AS id FROM chunk WHERE fts_rowid > ?').get(next * BLOCK_ROWS)?.id
      let resume = -1
      if (typeof seq === 'number') {
        const start = Math.floor((seq - 1) / BLOCK_ROWS)
        resume = start + BLOCKS_PER_STEP
        repack(db, start, resume - 1)
      }
      db.prepare('UPDATE chunk_meta SET value = ? WHERE key = ?').run(String(resume), CURSOR)
    } else {
      const block = dirty(db)
      if (typeof block === 'number') repack(db, block, block + BLOCKS_PER_STEP - 1)
    }
    db.exec('COMMIT')
    return false
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/** Finish or resume the build before establishing the read version. A
 * WAL checkpoint can change PRAGMA data_version during a large build. */
export async function prepareVectorPages(db: DatabaseSync, current: () => boolean, checkpoint: () => void): Promise<void> {
  if (!current()) return
  const next = cursor(db)
  if (next === '-1' && dirty(db) === undefined) return
  // Don't chase writers indefinitely. Budget one step per outstanding
  // dirty block, enough windows for the initial high-water mark and one
  // final cursor commit. Any intervening edits still pending at the end
  // cause this search to use the snapshot reader.
  const pending = next === undefined ? 0 : Number(db.prepare('SELECT count(*) AS n FROM vector_dirty_v2').get()?.n)
  const highest = next === '-1' ? 0 : Number(db.prepare('SELECT max(fts_rowid) AS id FROM chunk').get()?.id)
  const rows = next === '-1' ? 0 : Math.max(0, highest - Number(next ?? 0) * BLOCK_ROWS)
  const budget = pending + Math.ceil(rows / (BLOCK_ROWS * BLOCKS_PER_STEP)) + 1
  for (let i = 0; i < budget && current() && !step(db); i++) {
    checkpoint()
    await yieldTurn()
  }
}

interface Page {
  block: number
  doc_id: string
  embedding_model: string | null
  dimensions: number
  size: number
  data: Uint8Array
  checksum: number
}

interface Search {
  base: string
  expected: number
  query: Float32Array
  norm: number
  top: BestScores
  encoder?: string
  visible(doc: string): boolean
  omitted?: ReadonlySet<string>
  current(): boolean
  progress(count: number): void
}

/** A page can only exclude a row whose upper bound cannot beat the kth
 * exact score in preceding blocks. Fetch all other float32 vectors in
 * stable order. Memory use stays bounded even for all-equal embeddings. */
export async function searchVectorPages(db: DatabaseSync, search: Search): Promise<number | undefined> {
  const { base, query, norm, top, encoder, visible, omitted, current } = search
  if (query.length > MAX_DIMENSIONS || !current() || cursor(db) !== '-1' || dirty(db) !== undefined) return
  const excluded = omitted && new Set(db.prepare(`SELECT fts_rowid AS id FROM json_each(?) ids CROSS JOIN chunk
    WHERE chunk_id = ids.value AND base_id = ?`)
    .all(JSON.stringify([...omitted]), base).map(row => Number(row.id)))
  const pages = db.prepare(`SELECT * FROM vector_page_v2 WHERE base_id = ? AND block IN (
    SELECT DISTINCT block FROM vector_page_v2 WHERE base_id = ? AND block > ? ORDER BY block LIMIT ${BLOCKS_PER_STEP}
  ) ORDER BY block`)
  const source = db.prepare(`SELECT chunk_id, doc_id, embedding_model, embedding FROM json_each(?) ids
    CROSS JOIN chunk INDEXED BY chunk_fts_rowid_uniq WHERE fts_rowid = ids.value AND base_id = ?
    ORDER BY fts_rowid`)
  let block = -1, seen = 0, total = 0
  while (current()) {
    const batch = pages.all(base, base, block) as unknown as Page[]
    if (!batch.length) return seen === search.expected ? total : undefined
    const threshold = top.cutoff()
    const candidates: number[] = []
    for (const page of batch) {
      block = page.block
      seen += page.size
      if (!visible(page.doc_id)) continue
      if (encoder !== undefined && (page.embedding_model !== encoder || page.dimensions !== query.length)) continue
      if (crc32(page.data) !== page.checksum) {
        // Repair on the next search. Use the unmodified source this time.
        db.prepare('INSERT OR IGNORE INTO vector_dirty_v2(block) VALUES (?)').run(block)
        return
      }
      const n = collectCandidates(block, page.dimensions, page.size, page.data, query, norm, threshold, excluded, candidates)
      if (n === undefined) return
      total += n
    }
    if (candidates.length) {
      const exact = source.all(JSON.stringify(candidates), base)
      if (exact.length !== candidates.length) return
      for (const row of exact) {
        const blob = row.embedding as Uint8Array
        if (!blob || blob.byteLength !== query.byteLength || !visible(String(row.doc_id))
          || omitted?.has(String(row.chunk_id)) || (encoder !== undefined && row.embedding_model !== encoder)) return
        const aligned = blob.byteOffset % 4 ? Uint8Array.from(blob) : blob
        const vector = new Float32Array(aligned.buffer, aligned.byteOffset, query.length)
        top.offer(String(row.chunk_id), cosineFloat32(query, vector, norm))
      }
    }
    search.progress(total)
    await yieldTurn()
  }
}
