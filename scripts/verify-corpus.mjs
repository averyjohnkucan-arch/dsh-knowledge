#!/usr/bin/env node
// Compare a source tree with the documents indexed for one base.
// Reports files with no document, documents without chunks, and chunks without
// vectors. Exits non-zero while any of those remain, so it can gate a release.
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const directory = process.argv[2]
const baseId = process.argv[3]
if (directory === undefined || baseId === undefined) {
  console.error('usage: node scripts/verify-corpus.mjs <directory> <baseId> [database]')
  process.exit(2)
}
const database = resolve(process.argv[4] ?? join(homedir(), '.dsh', 'storages', 'knowledge-v2', 'knowledge-chunks.sqlite'))

async function walk(path, out) {
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) await walk(child, out)
    else if (entry.isFile()) out.push(child)
  }
  return out
}

const files = await walk(resolve(directory), [])
const expected = new Set(files)
const db = new DatabaseSync(database, { readOnly: true })
const rows = db.prepare("SELECT payload FROM document WHERE base_id = ? AND json_extract(payload, '$.sourceType') = 'file'").all(baseId)
const indexed = new Map()
for (const row of rows) {
  const doc = JSON.parse(row.payload)
  if (typeof doc.sourcePath === 'string') indexed.set(doc.sourcePath, doc)
}
const missing = [...expected].filter(path => !indexed.has(path))
const noChunks = []
const unembedded = []
for (const [path, doc] of indexed) {
  if (!expected.has(path)) continue
  if (!(doc.chunkCount > 0)) noChunks.push(path)
  const row = db.prepare('SELECT count(*) AS total, sum(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END) AS missing FROM chunk WHERE doc_id = ?').get(doc.id)
  const absent = Number(row?.missing ?? 0)
  if (absent > 0) unembedded.push({ path, absent, total: Number(row?.total ?? 0) })
}
const report = {
  database,
  baseId,
  files: expected.size,
  indexedFileDocuments: indexed.size,
  missingDocuments: missing.length,
  documentsWithoutChunks: noChunks.length,
  chunksWithoutVectors: unembedded.reduce((sum, entry) => sum + entry.absent, 0),
  missingSample: missing.slice(0, 5),
  unchunkedSample: noChunks.slice(0, 5),
  unembeddedSample: unembedded.slice(0, 5),
}
console.log(JSON.stringify(report, null, 2))
process.exit(missing.length > 0 || noChunks.length > 0 || unembedded.length > 0 ? 1 : 0)
