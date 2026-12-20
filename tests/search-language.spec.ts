import './helpers/provider-dns.js'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { embeddingKey } from '../src/knowledge/embedding-runtime.js'
import { compileLexicalQuery } from '../src/knowledge/lexical-query.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { containsStrictIdentifier, extractStrictIdentifiers, rankingIdentifiers } from '../src/knowledge/identifier.js'
import { rank, tokenize } from '../src/knowledge/retrieval.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import { attachContextWindows } from '../src/knowledge/search-context.js'
import { openStore } from '../src/knowledge/store.js'
import type { KnowledgeChunk, KnowledgeConfig } from '../src/knowledge/types.js'

function row(id: string, text: string, baseId = 'library'): KnowledgeChunk {
  return { id, text, docId: id, baseId, index: 0 }
}

async function fixture(chunks: KnowledgeChunk[], sqlite: boolean) {
  const store = await openStore(undefined, { allowMemory: true })
  onTestFinished(() => store.close())
  for (const id of ['library', 'other']) {
    await store.putBase({ id, name: id, description: '', createdAt: 1, updatedAt: 1 })
  }
  for (const { baseId, docId: id, text } of chunks) {
    await store.putDocument({ id, baseId, title: id, sourceType: 'text', chunkCount: 1,
      charCount: text.length, createdAt: 1, updatedAt: 1 })
  }
  await store.putChunkBatch(chunks)
  if (sqlite) {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch(chunks)
    Object.assign(store, { retrievalLane: db })
  }
  const config = resolveConfig(Config({} as Config), {
    embeddingProvider: 'none', searchMode: 'lexical', rerankModel: '', siblingChunks: 0,
  })
  const search = (settings: (id?: string) => KnowledgeConfig = () => config) =>
    new KnowledgeSearch(() => store, settings, () => {})
  return { store, config, search }
}

it('recognizes literal settings and model numbers without promoting incidental technical terms', () => {
  expect(rankingIdentifiers('p53 protein')).toEqual([{ value: 'p53', kind: 'compound' }])
  expect(rankingIdentifiers('Does p53 affect the transcription of other genes?')).toEqual([])
  expect(extractStrictIdentifiers('e.g. U.S.A. 测得0.85秒')).toEqual([])
  const [id] = extractStrictIdentifiers('字段client.cache_ttl的单位')
  expect(containsStrictIdentifier('服务端CLIENT.cache_ttl使用秒', id)).toBe(true)
  for (const other of ['client.cache_ttl_ms', 'other.client.cache_ttl', 'client.cache_ttl.seconds', 'old_client.cache_ttl']) {
    expect(containsStrictIdentifier(other, id)).toBe(false)
  }
})

it('keeps an exact model number even outside the initial in-memory BM25 pool', () => {
  const rows = [
    ...Array.from({ length: 300 }, (_, i) => row(String(i), i % 2 ? 'HD-705A installation manual' : 'HD 705 installation manual')),
    row('target', '详细步骤'.repeat(100) + '型号HD-705的校准方法。'),
  ]
  for (const query of ['HD-705', 'HD-705 installation manual', 'HD-705 如何校准']) {
    expect(rank(query, rows, { mode: 'lexical', topK: 1, threshold: 0, mmr: false, mmrLambda: 0 })[0].id).toBe('target')
  }
})

it.each([false, true])('finds separated Chinese terms within scope and respects omitted evidence (SQLite %s)', async sqlite => {
  const { search } = await fixture([
    row('target', '财务收到发票后交经理审批。'),
    row('excluded', '发票审批'), row('omitted', '发票审批'), row('hidden', '发票审批', 'other'),
  ], sqlite)
  const result = await search().search({
    query: '发票审批', baseId: 'library', filter: { excludeDocIds: ['excluded'] },
  }, { omitted: new Set(['omitted']) })
  expect(result.hits.map(hit => hit.docId)).toEqual(['target'])
  expect(result.total).toBe(1)
})

it.each([false, true])('excludes competing acronym comparisons only with evidence for both requested sides (SQLite %s)', async sqlite => {
  const { search } = await fixture([
    row('a', 'QA is approved.'), row('b', 'QC is denied.'),
    row('other', 'QA vs HR training.'), row('reverse', 'HR versus QC dates.'),
    row('both', 'QA vs HR also covers QC escalation.'),
  ], sqlite)
  for (const query of ['QA vs QC', 'qc vs. qa', 'QA versus QC']) {
    const result = await search().search({ query, baseId: 'library', topK: 10 })
    expect(result.hits.map(hit => hit.docId).sort(), query).toEqual(['a', 'b', 'both'])
  }
  const fallback = await fixture([row('only', 'QA vs HR training.')], sqlite)
  expect((await fallback.search().search({ query: 'QA vs QC' })).hits.map(h => h.docId)).toEqual(['only'])
})

it.each([false, true])('requires a short priority code without capturing its longer variants (SQLite %s)', async sqlite => {
  const { search } = await fixture([
    row('target', '出现p2优先级的事件由负责人处理'), row('suffix', 'P20 事件'),
    row('prefix', 'XP2 P2_backup 事件'), row('other', 'P2 事件', 'other'),
  ], sqlite)
  for (const query of ['出现P2应该联系谁？', 'P2', 'P2 优先级', 'P2 事件']) {
    const result = await search().search({ query, baseId: 'library' })
    expect(result.hits.map(hit => hit.docId), query).toEqual(['target'])
  }
})

it.each([false, true])('covers both versions of an API in a comparison and retains exclusions (SQLite %s)', async sqlite => {
  const { search } = await fixture([
    ...Array.from({ length: 80 }, (_, i) => row(String(i), '比较用量 平台一览 /v1/report/list 限额 每页返回多少条')),
    row('new', '文档'.repeat(500) + ' /v2/report/list 分页上限三十项。'),
    row('wrong', '/v2/report/listAll 每页返回九十条。'),
    row('hidden', '/v2/report/list', 'other'),
  ], sqlite)
  const request = { query: '比较 /v1/report/list 和 /v2/report/list ，两者每页分别返回多少条？', topK: 2, baseId: 'library' }
  const { hits } = await search().search(request)
  expect(hits.map(hit => hit.text.match(/v\d\/report\/list\b/)?.[0]).sort()).toEqual(['v1/report/list', 'v2/report/list'])
  expect(hits[0].score).toBeGreaterThanOrEqual(hits[1].score)
  const filtered = await search().search({ ...request, filter: { excludeDocIds: ['new'] } })
  expect(filtered.hits.some(hit => hit.docId === 'new' || hit.docId === 'hidden')).toBe(false)
})

it('keeps a final topic after a long sequence of non-BMP Han characters', async () => {
  const { search } = await fixture([row('pump', '冷却泵维护周期为五周')], true)
  const long = Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x20000 + i)).join('') + '冷却泵'
  const { hits } = await search().search({ query: long })
  expect(hits[0]?.docId).toBe('pump')
})

it('drops replaced or moved evidence and omits siblings from older revisions', async () => {
  const anchor = row('a', 'valid evidence')
  const { store } = await fixture([anchor], false)
  const hit = { ...anchor, chunkId: anchor.id, score: 1, documentTitle: anchor.docId }
  const current = () => attachContextWindows(store, [hit], '', 1, 200)
  await store.putChunkBatch([{ ...anchor, id: 'stale', index: 1, text: 'old', processingRevision: 'prior' }])
  expect(current()[0]).not.toHaveProperty('siblingContext')
  expect(current()[0].contextWindow?.after).toEqual([])
  await store.putChunkBatch([{ ...anchor, text: 'replaced' }])
  expect(current()).toEqual([])
  await store.putChunkBatch([anchor])
  await store.putDocument({ ...store.getDocument('a')!, baseId: 'other' })
  expect(current()).toEqual([])
})

it('does not send excerpts to the global reranker when a base overrides its destination', async () => {
  const { search, config } = await fixture([row('a', 'meteor'), row('b', 'meteor', 'other')], false)
  const global = { ...config, rerankModel: 'test', rerankBaseUrl: 'https://test.invalid' }
  const engine = search(id => id === 'other' ? config : global)
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected remote call'))
  try {
    for (const queries of [undefined, ['meteorite']]) {
      const result = await engine.search({ query: 'meteor', queries })
      expect(result.hits).toHaveLength(2)
      expect(result.reranked).toBe(false)
    }
    expect(send).not.toHaveBeenCalled()
  } finally { send.mockRestore() }
})

it('applies the surviving base settings when a saved scope also contains missing libraries', async () => {
  const { search, config } = await fixture([row('a', 'orbit'), row('b', 'orbit')], false)
  const engine = search(id => ({ ...config, topK: id === 'library' ? 1 : 2 }))
  const result = await engine.search({ query: 'orbit', baseIds: ['missing', 'library', 'library'] })
  expect(result.hits).toHaveLength(1)
  expect((await engine.search({ query: 'orbit', baseIds: ['missing'] })).hits).toEqual([])
})

it('checks the rerank destination again after retrieval, preserving scoped local results', async () => {
  const rows = [row('a', 'orbit'), row('b', 'orbit'), row('hidden', 'orbit', 'other')]
  const { store, search, config } = await fixture(rows, false)
  let settings = { ...config, rerankModel: 'test', rerankBaseUrl: 'https://test.invalid' }
  const engine = search(() => settings)
  Object.assign(store, { retrievalLane: {
    async lexical() {
      settings = { ...settings, rerankBaseUrl: 'https://changed.invalid' }
      return { hits: rows.map(chunk => ({ ...chunk, score: 1 })), total: rows.length }
    },
  } })
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected remote call'))
  try {
    const result = await engine.search({ query: 'orbit', baseId: 'library' })
    expect(result.hits.map(hit => hit.docId)).toEqual(['a', 'b'])
    expect(result.reranked).toBe(false)
    expect(send).not.toHaveBeenCalled()
  } finally { send.mockRestore() }
})

it.each([false, true])('covers distinct subjects in an explicit Chinese comparison (SQLite %s)', async sqlite => {
  const { search } = await fixture([
    row('a', '回收站记录'), row('b', '回收站记录时间'), row('c', '离线副本恢复'),
  ], sqlite)
  const result = await search().search({ query: '比较回收站记录和离线副本，分别保存多久？', topK: 2 })
  expect(result.hits.map(hit => hit.docId)).toContain('c')
  expect(result.hits[0].score).toBeGreaterThanOrEqual(result.hits[1].score)
})

it('keeps uppercase acronyms and complete supplementary Han characters in memory', () => {
  expect(tokenize('𠀀𠀁𠀂')).toEqual(['𠀀𠀁', '𠀁𠀂'])
  const options = { mode: 'lexical' as const, topK: 3, threshold: 0, mmr: false, mmrLambda: 0 }
  const rows = [row('it', 'IT desk'), row('other', 'support')]
  expect(rank('IT support', rows, options).map(hit => hit.id)).toContain('it')
  expect(rank('it support', rows, options).map(hit => hit.id)).toEqual(['other'])
})

it.each([false, true])('keeps compound identifiers intact in full prose (SQLite %s)', async sqlite => {
  const query = 'Which shipment contains XQ-7B and where is SN-9941-K8 stored?'
  expect(compileLexicalQuery(query).short).toEqual([])
  const { search } = await fixture([
    row('shipment', 'The item XQ-7B arrived Tuesday.'),
    row('warehouse', 'SN-9941-K8 is in the vault.'),
  ], sqlite)
  const { hits } = await search().search({ query })
  expect(hits.map(hit => hit.docId).sort()).toEqual(['shipment', 'warehouse'])
})

it.each([false, true])('covers each short code even after a crowded initial pool (SQLite %s)', async sqlite => {
  for (const [first, second] of [['Atlas v2', 'Hermes v3'], ['M1', 'M2']]) {
    const { search } = await fixture([
      ...Array.from({ length: 80 }, (_, i) => row(String(i), first + ' capacity')),
      row('new', 'Notes '.repeat(300) + second + ' capacity 16.'),
      row('other', second + ' capacity 12.', 'other'),
      row('omitted', second + ' capacity 7.'),
    ], sqlite)
    for (const query of [first + ' vs ' + second, first + ' ' + second + ' capacity']) {
      const request = { query, topK: 2, baseId: 'library' }
      const { hits } = await search().search(request, { omitted: new Set(['omitted']) })
      expect(hits.map(hit => hit.docId)).toContain('new')
      expect(hits.some(hit => hit.text.includes(first))).toBe(true)
      expect(hits.some(hit => hit.docId === 'omitted' || hit.docId === 'other')).toBe(false)
    }
  }
})

it.each(['QA', '26'])('ranks %s without excluding a sibling document', async term => {
  const { search } = await fixture([
    row('approval', term + ' approval was signed.'),
    row('inspection', 'Inspection completed yesterday.'),
  ], true)
  const { hits } = await search().search({ query: 'When were requirements for ' + term + ' approval and inspection completed?' })
  expect(hits.map(hit => hit.docId).sort()).toEqual(['approval', 'inspection'])
})

it('ranks a day and a decimal duration from separate passages ahead of common descriptive words', async () => {
  const noise = 'Canal expansion waterway commercial operation hours.'
  const { search } = await fixture([
    ...Array.from({ length: 12 }, (_, i) => row('noise-' + i, noise)),
    // Day numbers and decimal components also occur independently in other records.
    ...Array.from({ length: 30 }, (_, i) => row('log-' + i, 'Inventory 11 through 38. Received 26 cartons in June 2016.')),
    row('date', 'Canal expansion entered commercial operation on June 26, 2016.'),
    row('time', 'Canal trips took an average of 11.38 hours.'),
  ], true)
  const { hits } = await search().search({
    query: 'Canal expansion waterway commercial operation June 26 2016 11.38 hours', topK: 6,
  }, { focus: false })
  expect(hits.map(hit => hit.docId)).toEqual(expect.arrayContaining(['date', 'time']))
})

it('searches the full semantic scope across the 50,000-passage boundary', async () => {
  const encoder = resolveConfig(Config({} as Config), { embeddingProvider: 'openai',
    embeddingBaseUrl: 'https://fixture.invalid', embeddingModel: 'test', rerankModel: '', siblingChunks: 0 })
  const embeddingModel = embeddingKey(encoder)
  const chunks = [
    { ...row('target', 'Magnolia permit'), embeddingModel, embedding: [0, 1] },
    { ...row('semantic', 'The authorization has passed.'), embeddingModel, embedding: [1, 0] },
    ...Array.from({ length: 10 }, (_, i) => row(String(i), 'Magnolia timber')),
    row('partial', 'Magnolias'),
  ]
  const { store, search } = await fixture(chunks, true)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
  onTestFinished(() => { vi.unstubAllGlobals() })
  const db = store.retrievalLane as ChunkDatabase
  const scan = vi.spyOn(db, 'vector')
  const engine = search(() => encoder)
  const query = 'Magnolia permit'
  let n = chunks.length
  for (const total of [49_915, 50_025]) {
    while (n < total) {
      const rows = Array.from({ length: Math.min(1000, total - n) }, () =>
        ({ id: 'filler' + n, docId: 'noise', baseId: 'library', index: n++, text: 'Elsewhere' }))
      db.putChunkBatch(rows)
    }
    for (const mode of ['auto', 'hybrid'] as const) {
      for (const focus of [undefined, true, false]) {
        scan.mockClear()
        const result = await engine.search({ query, mode, baseId: 'library', topK: 20 }, { focus })
        expect(scan).toHaveBeenCalledOnce()
        expect(result.total).toBe(total)
        expect(result.retrieval).toMatchObject({ effectiveMode: 'hybrid', vector: { succeeded: true, returnedCount: 2 } })
        expect(result.hits.find(hit => hit.docId === 'semantic')?.vectorScore).toBeCloseTo(1)
        const focused = total >= 50_000 && (focus ?? (mode === 'auto'))
        expect(result.retrieval?.lexical.returnedCount).toBe(focused ? 1 : 12)
      }
    }
  }
}, 30_000)
