import test from 'node:test'
import assert from 'node:assert/strict'
import { OvisFallbackOcr, parseFile } from '../lib/testing.js'
import { makePdf } from './helpers.mjs'

function stub() {
  const engine = {
    recognizeCalls: 0,
    async recognize() { engine.recognizeCalls++; return 'fallback text' },
    dispose: async () => {},
  }
  return engine
}

test('GPU failure falls back to the secondary engine and cools down', async () => {
  let primaryCalls = 0
  const primary = {
    recognizePdf: async () => { primaryCalls++; throw new Error('CUDA out of memory') },
    recognize: async () => '',
    dispose: async () => {},
  }
  const fallback = stub()
  const engine = new OvisFallbackOcr({ primary, fallback, cooldownMs: 60_000, minFreeMiB: 0 })

  await assert.rejects(() => engine.recognizePdf(new Uint8Array([1])), /out of memory/)
  await assert.rejects(() => engine.recognizePdf(new Uint8Array([1])), /cooling down/)
  assert.equal(primaryCalls, 1, 'the primary is not retried during the cooldown')
  assert.equal(await engine.recognize(new Uint8Array([1]), 'eng'), 'fallback text')
})

test('a busy GPU is skipped before the primary starts', async () => {
  let primaryCalls = 0
  const primary = {
    recognizePdf: async () => { primaryCalls++; return { pages: [], ocrPages: 0, warnings: [], complete: true } },
    recognize: async () => '',
    dispose: async () => {},
  }
  const engine = new OvisFallbackOcr({ primary, fallback: stub(), cooldownMs: 60_000, minFreeMiB: 1_000_000_000 })
  await assert.rejects(() => engine.recognizePdf(new Uint8Array([1])), /GPU busy/)
  assert.equal(primaryCalls, 0)
})

test('parseFile uses the fallback engine for pages without a text layer', async () => {
  const primary = {
    recognizePdf: async () => { throw new Error('GPU busy') },
    recognize: async () => '',
    dispose: async () => {},
  }
  const fallback = stub()
  const engine = new OvisFallbackOcr({ primary, fallback, cooldownMs: 60_000, minFreeMiB: 0 })
  const parsed = await parseFile('scan.pdf', makePdf(''), {
    ocr: engine, ocrEnabled: true, ocrLanguage: 'eng', ocrMinTextChars: 16,
  })
  assert.match(parsed.markdown, /fallback text/)
  assert.ok(fallback.recognizeCalls >= 1)
})
