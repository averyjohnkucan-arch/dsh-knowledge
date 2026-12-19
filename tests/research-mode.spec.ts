import { expect, it, vi } from 'vitest'
import { registerResearchMode } from '../src/tool-knowledge/research-mode.js'
import { renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'

it('advertises disabled research mode without installing tool restrictions', async () => {
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '0')
  const on = vi.fn()
  registerResearchMode({ on } as never)
  expect(on).toHaveBeenCalledTimes(1)
  const handler = on.mock.calls[0]![1]
  const end = vi.fn(), next = vi.fn()
  await handler({ method: 'GET', url: '/api/knowledge/research-mode' }, { writeHead: vi.fn(), end }, next)
  expect(JSON.parse(end.mock.calls[0]![0])).toEqual({ researchOnly: false })
  await handler({ method: 'POST', url: '/api/session/uploadFile' }, {}, next)
  expect(next).toHaveBeenCalledOnce()
})

it('recommends only available continuation tools and supported arguments', () => {
  const render = () => renderKnowledgeSearchResult({ query: 'lease', mode: 'lexical', hits: [
    { chunkId: 'c', docId: 'd', baseId: 'b', documentTitle: 'terms', index: 0, text: 'lease', score: 1 },
  ] } as never)
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '1')
  expect(render()).toContain('knowledge_read_document with documentId="d"')
  expect(render()).not.toMatch(/knowledge_get_document|anchorChunkId/)
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '')
  expect(render()).toContain('knowledge_get_document')
})
