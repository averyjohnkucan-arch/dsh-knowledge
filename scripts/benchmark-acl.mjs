/**
 * Benchmark the two ACL strategies on a synthetic folder corpus.
 *
 *   node scripts/benchmark-acl.mjs
 *
 * Measures end-to-end search latency and how many documents the access
 * checker had to evaluate per query. The access callback simulates the cost
 * of a batched SMB/Graph permission probe (0.15 ms per document); a real
 * deployment batches 64 probes per SMB request and caches results for 60 s,
 * so absolute numbers depend on the file server.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, Retriever, DEFAULT_CONFIG } from '../lib/testing.js'

const BASES = 8
const DOCS_PER_BASE = 30
const CHUNKS_PER_DOC = 3
const TOP_K = 4
const ITERATIONS = 12
const ACL_MS_PER_DOC = 0.15
const QUERIES = ['policy travel', 'expense report', 'refund window', 'invoice approval', 'onboarding checklist', 'security review', 'vendor contract', 'payroll schedule', 'remote work', 'purchase order', 'data retention', 'incident response']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const dir = mkdtempSync(join(tmpdir(), 'kb2-bench-'))
const store = new Store(join(dir, 'bench.sqlite'), join(dir, 'raw'))
const bases = []
const documents = []

for (let b = 0; b < BASES; b++) {
  const base = store.createBase(`Base ${b}`, 'folder', { kind: 'folder', root: `/mnt/share/${b}`, smb: { server: 'fs01', share: `Share${b}`, prefix: '' } })
  bases.push(base)
  for (let d = 0; d < DOCS_PER_BASE; d++) {
    const index = b * DOCS_PER_BASE + d
    const doc = store.upsertDocument({ baseId: base.id, relPath: `Department ${b}/doc-${d}.md`, title: `Document ${index}`, mime: 'text/markdown' })
    const chunks = []
    for (let c = 0; c < CHUNKS_PER_DOC; c++) {
      const text = `Policy ${index}-${c}. ${QUERIES[index % QUERIES.length]} applies to department ${b}, item ${d}. `
        + `Reference ${index}-${c} covers travel refunds invoices and approvals.`
      chunks.push({
        id: `c_${index}_${c}`, documentId: doc.id, baseId: base.id, index: c, text,
        heading: `Policy ${index}`, pageStart: null, pageEnd: null,
        charStart: c * 200, charEnd: c * 200 + text.length, tokens: 20, sha256: `h${index}_${c}`,
      })
    }
    store.commitDocument({
      documentId: doc.id,
      markdown: chunks.map(chunk => chunk.text).join('\n\n'),
      revision: `r${index}`,
      pages: 1,
      sha256: `sha${index}`,
      chunks,
    })
    documents.push(doc)
  }
}

// 60% of documents are visible to the test principal.
const visible = new Set(documents.filter((_, index) => index % 10 < 6).map(doc => doc.id))
let lastChecked = 0
const access = async (ids) => {
  await sleep(ids.length * ACL_MS_PER_DOC) // simulate permission probes
  lastChecked += ids.length
  return new Set(ids.filter(id => visible.has(id)))
}

const config = { ...DEFAULT_CONFIG, rerankModel: '', rerankBaseUrl: '' }
const retriever = new Retriever(store, () => config)
const baseIds = bases.map(base => base.id)

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
}

async function run(mode) {
  const times = []
  const checks = []
  const hitsByQuery = new Map()
  for (const query of QUERIES) {
    // Warm caches outside the measured window.
    await retriever.search({ query, baseIds, topK: TOP_K, mode: 'lexical', aclMode: mode }, access)
    for (let i = 0; i < ITERATIONS; i++) {
      lastChecked = 0
      const started = performance.now()
      const result = await retriever.search({ query, baseIds, topK: TOP_K, mode: 'lexical', aclMode: mode }, access)
      times.push(performance.now() - started)
      checks.push(lastChecked)
      hitsByQuery.set(query, result.hits.map(hit => hit.chunkId).join(','))
    }
  }
  return {
    mode,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    mean: times.reduce((a, b) => a + b, 0) / times.length,
    checks: checks.reduce((a, b) => a + b, 0) / checks.length,
    hitsByQuery,
  }
}

const pre = await run('prefilter')
const post = await run('postfilter')

let mismatches = 0
for (const query of QUERIES) {
  if (pre.hitsByQuery.get(query) !== post.hitsByQuery.get(query)) mismatches++
}

const fmt = value => value.toFixed(2)
console.log(`corpus: ${BASES} bases × ${DOCS_PER_BASE} docs × ${CHUNKS_PER_DOC} chunks = ${BASES * DOCS_PER_BASE * CHUNKS_PER_DOC} chunks; visible docs: ${visible.size}/${documents.length}`)
console.log('')
console.log('| mode | p50 ms | p95 ms | mean ms | docs checked / query |')
console.log('|---|---:|---:|---:|---:|')
console.log(`| prefilter | ${fmt(pre.p50)} | ${fmt(pre.p95)} | ${fmt(pre.mean)} | ${fmt(pre.checks)} |`)
console.log(`| postfilter | ${fmt(post.p50)} | ${fmt(post.p95)} | ${fmt(post.mean)} | ${fmt(post.checks)} |`)
console.log('')
console.log(`result parity across ${QUERIES.length} queries: ${mismatches === 0 ? 'identical hit sets and order' : `${mismatches} mismatches`}`)
store.close()
