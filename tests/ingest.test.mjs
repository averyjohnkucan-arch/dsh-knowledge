import test from 'node:test'
import assert from 'node:assert/strict'
import { Ingestor, Retriever, DEFAULT_CONFIG, DisabledOcr } from '../lib/testing.js'
import { openStore } from './helpers.mjs'

function deps(store, overrides = {}) {
  const config = { ...DEFAULT_CONFIG, ...overrides }
  return {
    store,
    ingestor: new Ingestor({ store, configForBase: () => config, ocr: new DisabledOcr() }),
    config,
  }
}

test('ingest: markdown becomes searchable chunks', async () => {
  const { store } = openStore()
  const { ingestor, config } = deps(store)
  const base = store.createBase('Docs', 'internal', null)
  const report = await ingestor.ingestUpload(base.id, 'refunds.md', new TextEncoder().encode('# Refunds\n\nRefunds are available within thirty days of purchase.'))
  assert.equal(report.status, 'ready')
  assert.ok(report.chunks >= 1)

  const retriever = new Retriever(store, () => config)
  const result = await retriever.search({ query: 'refund', baseIds: [base.id], topK: 4, mode: 'lexical' })
  assert.ok(result.hits.length >= 1)
  assert.match(result.hits[0].citation, /^\/knowledge\/documents\//)
})

test('ingest: identical content is unchanged', async () => {
  const { store } = openStore()
  const { ingestor } = deps(store)
  const base = store.createBase('Docs', 'internal', null)
  const data = new TextEncoder().encode('# Same\n\nUnchanged content.')
  const first = await ingestor.ingestUpload(base.id, 'same.md', data)
  const second = await ingestor.ingestUpload(base.id, 'same.md', data)
  assert.equal(first.status, 'ready')
  assert.equal(second.status, 'unchanged')
})

test('ingest: empty document fails with a clear error', async () => {
  const { store } = openStore()
  const { ingestor } = deps(store)
  const base = store.createBase('Docs', 'internal', null)
  const report = await ingestor.ingestUpload(base.id, 'empty.md', new TextEncoder().encode('   '))
  assert.equal(report.status, 'failed')
  assert.match(String(report.error), /no text/)
})
