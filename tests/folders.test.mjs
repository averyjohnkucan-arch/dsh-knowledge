import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { FolderSource, Ingestor, DEFAULT_CONFIG, DisabledOcr } from '../lib/testing.js'
import { openStore, tempDir } from './helpers.mjs'

test('folder sync: create, update, delete', async () => {
  const { store } = openStore()
  const config = { ...DEFAULT_CONFIG }
  const ingestor = new Ingestor({ store, configForBase: () => config, ocr: new DisabledOcr() })
  const source = new FolderSource(store, ingestor)
  const root = tempDir('kb2-folder-')
  mkdirSync(join(root, 'eng'), { recursive: true })
  writeFileSync(join(root, 'eng', 'a.md'), '# Alpha\n\nAlpha content about invoices.')
  writeFileSync(join(root, 'eng', 'b.md'), '# Beta\n\nBeta content about payroll.')
  writeFileSync(join(root, 'eng', 'skip.bin'), 'binary')

  const base = store.createBase('Share', 'folder', { kind: 'folder', root })

  let report = await source.sync(base.id, root)
  assert.equal(report.created, 2)
  assert.equal(report.failed, 0)
  assert.equal(store.listDocuments(base.id).length, 2)

  writeFileSync(join(root, 'eng', 'a.md'), '# Alpha\n\nAlpha content about invoices and refunds.')
  report = await source.sync(base.id, root)
  assert.equal(report.updated, 1)

  rmSync(join(root, 'eng', 'b.md'))
  report = await source.sync(base.id, root)
  assert.equal(report.deleted, 1)
  assert.equal(store.listDocuments(base.id).length, 1)
})
