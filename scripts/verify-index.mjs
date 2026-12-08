#!/usr/bin/env node
// Verify that every non-directory document in a base has chunks and vectors.
// Usage: node scripts/verify-index.mjs [database] [baseId]
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

const database = process.argv[2] ?? join(homedir(), '.dsh/storages/knowledge-chunks.sqlite')
const baseId = process.argv[3]
const db = new DatabaseSync(database, { readOnly: true })
const scope = baseId === undefined ? '' : ' AND base_id = ?'
const params = baseId === undefined ? [] : [baseId]

const chunkless = db.prepare(`
  SELECT count(*) AS n FROM document d
  WHERE json_extract(d.payload, '$.sourceType') != 'directory'
    AND NOT EXISTS (SELECT 1 FROM chunk c WHERE c.doc_id = d.id)${scope.replace('base_id', 'd.base_id')}
`).get(...params).n
const chunks = db.prepare(`SELECT count(*) AS n FROM chunk WHERE embedding IS NOT NULL${scope}`).get(...params).n
const empty = db.prepare(`SELECT count(*) AS n FROM chunk WHERE embedding IS NULL${scope}`).get(...params).n
const documents = db.prepare(`SELECT count(*) AS n FROM document WHERE 1 = 1${scope}`).get(...params).n
console.log(JSON.stringify({ database, baseId: baseId ?? 'all', documents, chunks, chunksWithVectors: chunks, chunksWithoutVectors: empty, chunklessDocuments: chunkless }, null, 2))
const ok = chunkless === 0 && empty === 0
process.exitCode = ok ? 0 : 1
