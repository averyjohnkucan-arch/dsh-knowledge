import test from 'node:test'
import assert from 'node:assert/strict'
import { parseFile, isSupported, mimeFor, DisabledOcr } from '../lib/testing.js'
import { makePdf } from './helpers.mjs'

const options = { ocr: new DisabledOcr(), ocrEnabled: true, ocrLanguage: 'eng', ocrMinTextChars: 16 }

test('text and markdown parse verbatim', async () => {
  const parsed = await parseFile('notes.md', new TextEncoder().encode('# Title\n\nBody text.'), options)
  assert.match(parsed.markdown, /# Title/)
  assert.equal(parsed.pages, 1)
})

test('html converts to markdown', async () => {
  const parsed = await parseFile('page.html', new TextEncoder().encode('<h1>Hello</h1><p>A <b>bold</b> claim.</p>'), options)
  assert.match(parsed.markdown, /# Hello/)
  assert.match(parsed.markdown, /\*\*bold\*\*/)
})

test('pdf text layer extracts', async () => {
  const parsed = await parseFile('doc.pdf', makePdf('Refunds within thirty days'), options)
  assert.match(parsed.markdown, /Refunds within thirty days/)
  assert.match(parsed.markdown, /<!-- page: 1 -->/)
  assert.equal(parsed.pages, 1)
})

test('pdf parse uses a whole-document OCR engine when present', async () => {
  const stub = {
    async recognize() { return '' },
    async recognizePdf() {
      return { pages: [{ page: 1, text: 'OCR page one' }, { page: 2, text: 'OCR page two' }], ocrPages: 1, warnings: [], complete: true }
    },
    async dispose() {},
  }
  const parsed = await parseFile('scan.pdf', makePdf('ignored'), { ...options, ocr: stub })
  assert.match(parsed.markdown, /<!-- page: 1 -->\n\nOCR page one/)
  assert.match(parsed.markdown, /<!-- page: 2 -->\n\nOCR page two/)
  assert.equal(parsed.pages, 2)
  assert.equal(parsed.ocrPages, 1)
})

test('unsupported types throw a user-facing error', async () => {
  await assert.rejects(() => parseFile('clip.exe', new Uint8Array([1, 2, 3]), options), /Unsupported/)
})

test('mime and support map', () => {
  assert.equal(mimeFor('a.pdf'), 'application/pdf')
  assert.ok(isSupported('a.md'))
  assert.ok(!isSupported('a.exe'))
})
