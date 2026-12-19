import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Config, KnowledgeService } from '../src/knowledge/index.js'
import { runResearch } from '../src/tool-knowledge/research.js'
import { isolatedHome } from './helpers/isolated-home.js'
import { fakeDomain } from './helpers/memory-kv-table.js'

it('allows a quotation correction after two duplicate searches', async () => {
  await isolatedHome()
  vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '1')
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config), embeddingProvider: 'none', embeddingModel: '', rerankModel: '',
  })
  onTestFinished(() => fiber.dispose())
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  const base = await service.createBase({ name: 'Records' })
  const quote = 'The permit for Raven Hill expires in July.'
  await service.addTextDocument({ baseId: base.id, title: 'Permit', content: quote })
  await service.waitForIdle()
  let calls = 0
  const report = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 5,
  }, async turn => {
    if (++calls <= 3) return { name: 'search_library', args: { query: 'Raven Hill', plan: ['Find the permit'] } }
    if (calls === 5) expect(turn.feedback).toContain('Could not verify')
    return { name: 'finish_research', args: { gaps: [], findings: [{
      source: 'S1', claim: 'Permit expires in July', quote: calls === 4 ? quote.replace('July', 'June') : quote,
    }] } }
  })
  expect(calls).toBe(5)
  expect(report.status).toBe('complete')
  expect(report.findings[0]?.quote).toBe(quote)
})
