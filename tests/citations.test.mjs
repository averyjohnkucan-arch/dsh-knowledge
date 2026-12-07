import test from 'node:test'
import assert from 'node:assert/strict'
import { citationPath, parseCitation, isKnowledgeCitationPath } from '../lib/testing.js'

test('citation path round-trips', () => {
  const path = citationPath('doc1', 'chunk1', 'rev1')
  assert.equal(path, '/knowledge/documents/doc1/markdown/rev1?chunk=chunk1&view=1#citation')
  assert.ok(isKnowledgeCitationPath(path))
  assert.equal(parseCitation(path), path)
})

test('foreign or malformed links are rejected', () => {
  assert.equal(parseCitation('https://evil.example/knowledge/documents/doc1/markdown/rev1?chunk=chunk1&view=1#citation', 'https://dsh.internal'), undefined)
  assert.ok(!isKnowledgeCitationPath('/knowledge/documents/doc1?chunk=chunk1'))
  assert.ok(!isKnowledgeCitationPath('javascript:alert(1)'))
})
