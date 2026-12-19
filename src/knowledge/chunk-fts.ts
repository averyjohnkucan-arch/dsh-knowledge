import type { DatabaseSync } from 'node:sqlite'

/** A valid-looking external-content FTS table may still be empty after an
 * interrupted rebuild. Commit the marker and rebuild together, checking
 * again after acquiring the writer lock in case another instance won. */
function migrate(db: DatabaseSync, key: string, version: string, apply: () => void): void {
  const current = () => db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(key)?.value === version
  if (current()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!current()) {
      apply()
      db.prepare('INSERT INTO chunk_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, version)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// Embedding checkpoints name search_text even when its value is unchanged.
// Only replace trigram postings for actual edits.
const updateTrigrams = `CREATE TRIGGER IF NOT EXISTS chunk_au AFTER UPDATE OF search_text ON chunk
  WHEN OLD.search_text IS NOT NEW.search_text BEGIN
    INSERT INTO chunk_fts(chunk_fts, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
    INSERT INTO chunk_fts(rowid, search_text) VALUES (NEW.fts_rowid, NEW.search_text);
  END;`

const trigrams = `
  CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
    search_text, content='chunk', content_rowid='fts_rowid', tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS chunk_ai AFTER INSERT ON chunk BEGIN
    UPDATE chunk SET fts_rowid = (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM chunk)
      WHERE chunk_id = NEW.chunk_id;
    INSERT INTO chunk_fts(rowid, search_text)
    SELECT fts_rowid, search_text FROM chunk WHERE chunk_id = NEW.chunk_id;
  END;
  CREATE TRIGGER IF NOT EXISTS chunk_ad AFTER DELETE ON chunk BEGIN
    INSERT INTO chunk_fts(chunk_fts, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
  END;
  ${updateTrigrams}
`

/** The stable FTS key also identifies vector page offsets. VACUUM may
 * renumber implicit rowids, so legacy stores need a one-time backfill. */
export function installChunkFts(db: DatabaseSync): void {
  migrate(db, 'fts_rowid_migrated', '1', () => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('chunk') WHERE name = 'fts_rowid'").get()) {
      db.exec('ALTER TABLE chunk ADD COLUMN fts_rowid INTEGER')
    }
    db.exec('UPDATE chunk SET fts_rowid = rowid WHERE fts_rowid IS NULL')
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS chunk_fts_rowid_uniq ON chunk(fts_rowid)')
    const fts = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunk_fts'").get()
    if (typeof fts?.sql !== 'string' || !fts.sql.includes('fts_rowid')) {
      db.exec(`DROP TRIGGER IF EXISTS chunk_ai;
        DROP TRIGGER IF EXISTS chunk_ad;
        DROP TRIGGER IF EXISTS chunk_au;
        DROP TABLE IF EXISTS chunk_fts;`)
    }
    db.exec(trigrams)
    db.exec(`INSERT INTO chunk_fts(chunk_fts) VALUES('rebuild')`)
  })
  db.exec(trigrams)
  migrate(db, 'fts_update_guard', '1', () => {
    db.exec('DROP TRIGGER IF EXISTS chunk_au')
    db.exec(updateTrigrams)
  })
  // Whole words have separate frequencies so a name gets different
  // evidence from a substring. Revision 2 keeps identifiers like AB_123.
  // Use the key assigned by chunk_ai regardless of trigger order.
  migrate(db, 'word_index', '2', () => {
    db.exec(`
      DROP TABLE IF EXISTS chunk_words;
      CREATE VIRTUAL TABLE chunk_words USING fts5(
        search_text, content='chunk', content_rowid='fts_rowid',
        tokenize='unicode61 remove_diacritics 0 tokenchars ''_'''
      );
      CREATE TRIGGER IF NOT EXISTS chunk_words_ai AFTER UPDATE OF fts_rowid ON chunk
      WHEN OLD.fts_rowid IS NULL AND NEW.fts_rowid IS NOT NULL BEGIN
        INSERT INTO chunk_words(rowid, search_text) VALUES (NEW.fts_rowid, NEW.search_text);
      END;
      CREATE TRIGGER IF NOT EXISTS chunk_words_ad AFTER DELETE ON chunk BEGIN
        INSERT INTO chunk_words(chunk_words, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
      END;
      CREATE TRIGGER IF NOT EXISTS chunk_words_au AFTER UPDATE OF search_text ON chunk
      WHEN OLD.search_text IS NOT NEW.search_text BEGIN
        INSERT INTO chunk_words(chunk_words, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
        INSERT INTO chunk_words(rowid, search_text) VALUES (NEW.fts_rowid, NEW.search_text);
      END;
      INSERT INTO chunk_words(chunk_words) VALUES('rebuild');
    `)
  })
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS chunk_word_frequency USING fts5vocab(chunk_words, 'row')")
}

/** Run after migrating legacy bundles so the first count includes every
 * published passage. Thereafter each edit maintains its own counts. */
export function installPassageCounts(db: DatabaseSync): void {
  migrate(db, 'passage_counts', '1', () => {
    const add = `INSERT INTO passage_count_base VALUES(NEW.base_id, 1)
      ON CONFLICT(base_id) DO UPDATE SET n = n + 1;
      INSERT INTO passage_count_doc VALUES(NEW.base_id, NEW.doc_id, 1)
      ON CONFLICT(base_id, doc_id) DO UPDATE SET n = n + 1;`
    const remove = `UPDATE passage_count_base SET n = n - 1 WHERE base_id = OLD.base_id;
      DELETE FROM passage_count_base WHERE base_id = OLD.base_id AND n = 0;
      UPDATE passage_count_doc SET n = n - 1 WHERE base_id = OLD.base_id AND doc_id = OLD.doc_id;
      DELETE FROM passage_count_doc WHERE base_id = OLD.base_id AND doc_id = OLD.doc_id AND n = 0;`
    db.exec(`
      CREATE TABLE passage_count_base(base_id TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE passage_count_doc(base_id TEXT NOT NULL, doc_id TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(base_id, doc_id)) WITHOUT ROWID;
      INSERT INTO passage_count_doc SELECT base_id, doc_id, COUNT(*) FROM chunk GROUP BY doc_id, base_id;
      INSERT INTO passage_count_base SELECT base_id, SUM(n) FROM passage_count_doc GROUP BY base_id;
      CREATE TRIGGER passage_count_insert AFTER INSERT ON chunk BEGIN ${add} END;
      CREATE TRIGGER passage_count_delete AFTER DELETE ON chunk BEGIN ${remove} END;
      CREATE TRIGGER passage_count_move AFTER UPDATE OF base_id, doc_id ON chunk
        WHEN OLD.base_id IS NOT NEW.base_id OR OLD.doc_id IS NOT NEW.doc_id BEGIN ${remove} ${add} END;
    `)
  })
}
