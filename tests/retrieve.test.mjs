import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Ingestor, Retriever, DEFAULT_CONFIG, DisabledOcr } from '../lib/testing.js'
import { openStore } from './helpers.mjs'

test('vector lane uses the embedding endpoint and fuses with lexical', async () => {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const payload = JSON.parse(body)
      const inputs = Array.isArray(payload.input) ? payload.input : [payload.input]
      // Deterministic 4-dim vectors: invoices vs payroll.
      const vectors = inputs.map(text => {
        const value = String(text).toLowerCase()
        return [value.includes('invoice') ? 1 : 0, value.includes('payroll') ? 1 : 0, 0.2, 0.1]
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { store } = openStore()
    const config = {
      ...DEFAULT_CONFIG,
      embeddingProvider: 'openai',
      embeddingBaseUrl: `http://127.0.0.1:${port}/v1`,
      embeddingModel: 'mock-embed',
    }
    const ingestor = new Ingestor({ store, configForBase: () => config, ocr: new DisabledOcr() })
    const base = store.createBase('Docs', 'internal', null)
    await ingestor.ingestUpload(base.id, 'invoices.md', new TextEncoder().encode('# Invoices\n\nSend invoices to the finance team.'))
    await ingestor.ingestUpload(base.id, 'payroll.md', new TextEncoder().encode('# Payroll\n\nPayroll runs on the fifteenth.'))

    const retriever = new Retriever(store, () => config)
    const result = await retriever.search({ query: 'invoice', baseIds: [base.id], topK: 2, mode: 'hybrid' })
    assert.equal(result.mode, 'hybrid')
    assert.ok(result.hits.length >= 1)
    assert.ok(result.hits[0].vectorScore !== null)
    assert.match(result.hits[0].title, /invoices/i)
  } finally {
    server.close()
  }
})

test('lexical mode returns citation paths with revision', async () => {
  const { store } = openStore()
  const config = { ...DEFAULT_CONFIG }
  const ingestor = new Ingestor({ store, configForBase: () => config, ocr: new DisabledOcr() })
  const base = store.createBase('Docs', 'internal', null)
  await ingestor.ingestUpload(base.id, 'a.md', new TextEncoder().encode('# A\n\nExpense reports are due monthly.'))
  const retriever = new Retriever(store, () => config)
  const result = await retriever.search({ query: 'expense reports', baseIds: [base.id], topK: 3, mode: 'lexical' })
  assert.equal(result.mode, 'lexical')
  assert.ok(result.hits[0].citation.includes('/markdown/'))
})
