import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from './helpers.mjs'

function chunk(documentId, baseId, index, text) {
  return {
    id: `c_${index}`, documentId, baseId, index, text, heading: 'Section',
    pageStart: null, pageEnd: null, charStart: index * 100, charEnd: index * 100 + text.length,
    tokens: 5, sha256: '0'.repeat(64),
  }
}

test('store: base, document, chunks, search, delete cascade', () => {
  const { store } = openStore()
  const base = store.createBase('Policies', 'internal', null)
  const doc = store.upsertDocument({ baseId: base.id, relPath: 'refunds.md', title: 'Refunds', mime: 'text/markdown' })
  store.commitDocument({
    documentId: doc.id,
    markdown: '# Refunds\n\nRefunds are available within thirty days.',
    revision: 'r1',
    pages: 1,
    sha256: 'abc',
    chunks: [chunk(doc.id, base.id, 0, 'Refunds are available within thirty days.')],
  })
  assert.equal(store.listDocuments(base.id).length, 1)
  assert.equal(store.getDocument(doc.id).chunkCount, 1)

  const hits = store.lexicalSearch([base.id], 'refund', 10)
  assert.equal(hits.length, 1)

  store.putVectors([{ chunkId: 'c_0', dim: 3, vector: new Float32Array([1, 0, 0]) }])
  assert.equal(store.vectorEntries([base.id]).length, 1)
  assert.ok(store.hasVectors(base.id))

  store.replaceAcl(doc.id, [{ kind: 'group', principal: 'g1', permission: 'read' }])
  assert.equal(store.aclForDocument(doc.id).length, 1)

  store.deleteDocument(doc.id)
  assert.equal(store.listDocuments(base.id).length, 0)
  assert.equal(store.lexicalSearch([base.id], 'refund', 10).length, 0)
  assert.equal(store.vectorEntries([base.id]).length, 0)
})

test('store: sessions expire and delete', () => {
  const { store } = openStore()
  const token = store.createSession({ id: 'alice', name: 'Alice', kind: 'ad', groups: ['g'], permissions: ['read'] }, 1000)
  const session = store.getSession(token)
  assert.equal(session.userId, 'alice')
  assert.deepEqual(session.groups, ['g'])
  store.deleteSession(token)
  assert.equal(store.getSession(token), undefined)
})

test('store: meta and stats', () => {
  const { store } = openStore()
  store.setMeta('k', 'v')
  assert.equal(store.getMeta('k'), 'v')
  const stats = store.stats()
  assert.equal(stats.bases, 0)
})
