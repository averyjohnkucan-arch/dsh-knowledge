import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkMarkdown, splitBlocks } from '../lib/testing.js'

const md = `# Handbook

Intro paragraph about the company.

## Refunds

Customers may request a refund within 30 days of purchase.

### Exceptions

Digital goods are non-refundable except where required by law.

\`\`\`js
const refund = (days) => days <= 30
\`\`\`

| Item | Window |
| --- | --- |
| Physical | 30 days |
| Digital | none |
`

test('chunks are exact slices with ordered offsets', () => {
  const chunks = chunkMarkdown(md, { chunkSize: 60, chunkOverlap: 10 })
  assert.ok(chunks.length >= 2)
  for (const chunk of chunks) {
    assert.equal(chunk.text, md.slice(chunk.charStart, chunk.charEnd))
    assert.ok(chunk.tokens > 0)
  }
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].charStart >= chunks[i - 1].charStart)
  }
})

test('heading path is carried into chunks', () => {
  const chunks = chunkMarkdown(md, { chunkSize: 55, chunkOverlap: 0 })
  const refund = chunks.find(chunk => chunk.text.includes('30 days of purchase'))
  assert.ok(refund)
  assert.match(refund.heading, /Refunds/)
})

test('code fences stay intact', () => {
  const big = `# Code\n\n\`\`\`js\n${'const value = 1\n'.repeat(40)}\`\`\`\n`
  const chunks = chunkMarkdown(big, { chunkSize: 120, chunkOverlap: 0 })
  for (const chunk of chunks) {
    const opens = (chunk.text.match(/```/g) ?? []).length
    assert.equal(opens % 2, 0, 'a chunk must not split a fenced block')
  }
})

test('page markers set page ranges', () => {
  const paged = `<!-- page: 1 -->\n\nAlpha text.\n\n<!-- page: 2 -->\n\nBeta text.`
  const blocks = splitBlocks(paged)
  assert.deepEqual(blocks.filter(block => block.kind === 'paragraph').map(block => block.page), [1, 2])
  const chunks = chunkMarkdown(paged, { chunkSize: 20, chunkOverlap: 0 })
  const pages = chunks.flatMap(chunk => [chunk.pageStart, chunk.pageEnd]).filter(page => page !== null)
  assert.deepEqual([...new Set(pages)], [1, 2])
})

test('overlap creates overlapping ranges but forward progress', () => {
  const chunks = chunkMarkdown(md, { chunkSize: 50, chunkOverlap: 30 })
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].charStart > chunks[i - 1].charStart)
  }
  assert.ok(chunks.some((chunk, index) => index > 0 && chunk.charStart < chunks[index - 1].charEnd))
})
