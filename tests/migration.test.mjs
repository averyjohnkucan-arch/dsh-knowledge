import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrateLegacyConfig } from '../lib/testing.js'
import { tempDir } from './helpers.mjs'

test('v1 global overrides migrate to v2 config', async () => {
  const home = tempDir('kb2-home-')
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'knowledge.json'), JSON.stringify({
    global: { overrides: { ocrEnabled: true, keepInternalMarkdown: true, chunkSize: 640, topK: 6, documentProcessorProvider: 'ovis-local' } },
  }))
  const migrated = await migrateLegacyConfig(home)
  assert.equal(migrated.ocrEnabled, true)
  assert.equal(migrated.keepInternalMarkdown, true)
  assert.equal(migrated.chunkSize, 640)
  assert.equal(migrated.topK, 6)
})

test('missing file returns empty overrides', async () => {
  const migrated = await migrateLegacyConfig(tempDir('kb2-none-'))
  assert.deepEqual(migrated, {})
})
