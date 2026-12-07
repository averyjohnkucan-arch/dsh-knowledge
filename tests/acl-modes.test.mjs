import test from 'node:test'
import assert from 'node:assert/strict'
import { Retriever, DEFAULT_CONFIG } from '../lib/testing.js'
import { openStore } from './helpers.mjs'

function buildCorpus(store, count) {
  const base = store.createBase('Docs', 'folder', { kind: 'folder', root: '/mnt/share', smb: { server: 'fs01', share: 'Dept', prefix: '' } })
  const docs = []
  for (let i = 0; i < count; i++) {
    const doc = store.upsertDocument({ baseId: base.id, relPath: `Engineering/doc-${i}.md`, title: `Doc ${i}`, mime: 'text/markdown' })
    store.commitDocument({
      documentId: doc.id,
      markdown: `# Policy ${i}\n\nPolicy number ${i} covers travel and refunds.`,
      revision: `r${i}`,
      pages: 1,
      sha256: `sha${i}`,
      chunks: [{
        id: `c_${i}`, documentId: doc.id, baseId: base.id, index: 0,
        text: `Policy number ${i} covers travel and refunds.`, heading: `Policy ${i}`,
        pageStart: null, pageEnd: null, charStart: 0, charEnd: 40, tokens: 8, sha256: `csha${i}`,
      }],
    })
    docs.push(doc)
  }
  return { base, docs }
}

test('prefilter and postfilter return the same visible hits', async () => {
  const { store } = openStore()
  buildCorpus(store, 12)
  const config = { ...DEFAULT_CONFIG, searchMode: 'lexical', rerankModel: '', rerankBaseUrl: '' }
  const retriever = new Retriever(store, () => config)
  // Allow even-numbered documents only.
  const access = async (ids) => new Set(ids.filter(id => Number(id.split('_')[1]) % 2 === 0))

  const pre = await retriever.search({ query: 'policy travel', baseIds: store.listBases().map(b => b.id), topK: 3, mode: 'lexical', aclMode: 'prefilter' }, access)
  const post = await retriever.search({ query: 'policy travel', baseIds: store.listBases().map(b => b.id), topK: 3, mode: 'lexical', aclMode: 'postfilter' }, access)

  assert.deepEqual(post.hits.map(hit => hit.chunkId), pre.hits.map(hit => hit.chunkId))
  assert.equal(post.acl.mode, 'postfilter')
  assert.equal(pre.acl.mode, 'prefilter')
  assert.ok(pre.acl.checked >= 12)
  assert.ok(pre.acl.hidden >= 5)
  assert.ok(post.acl.checked >= 3)
  for (const hit of pre.hits) assert.equal(Number(hit.documentId.split('_')[1]) % 2, 0)
})

test('postfilter stops checking once enough visible hits exist', async () => {
  const { store } = openStore()
  buildCorpus(store, 40)
  const config = { ...DEFAULT_CONFIG, rerankModel: '', rerankBaseUrl: '' }
  const retriever = new Retriever(store, () => config)
  // Everything visible: postfilter should check only the head of the list.
  const access = async (ids) => new Set(ids)
  const pre = await retriever.search({ query: 'policy', baseIds: store.listBases().map(b => b.id), topK: 2, mode: 'lexical', aclMode: 'prefilter' }, access)
  const post = await retriever.search({ query: 'policy', baseIds: store.listBases().map(b => b.id), topK: 2, mode: 'lexical', aclMode: 'postfilter' }, access)
  assert.ok(post.acl.checked < pre.acl.checked)
  assert.deepEqual(post.hits.map(hit => hit.chunkId), pre.hits.map(hit => hit.chunkId))
})
