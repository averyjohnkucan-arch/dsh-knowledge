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

it('bounds retries of an unsupported draft answer', async () => {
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
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 10,
  }, async () => {
    calls++
    if (calls === 1) return { name: 'search_library', args: { query: 'Raven Hill', plan: ['Find the permit'] } } as never
    // A draft answer with no citation handles can never become supported by
    // repeating the same instruction. It must stop after the repair budget.
    return { name: 'finish_research', args: {
      gaps: [], findings: [{ source: 'S1', claim: 'Permit expires in July', quote }],
      answer: 'The permit expires in July.',
    } } as never
  })
  expect(calls).toBe(4)
  expect(report.status).toBe('partial')
  expect(report.gaps.join(' ')).toContain('did not reference the verified findings')
})

it('caps repeated unknown tools and malformed tool arguments at three invalid decisions', async () => {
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
  await service.addTextDocument({ baseId: base.id, title: 'Permit', content: 'Raven Hill expires in July.' })
  await service.waitForIdle()

  let unknownCalls = 0
  const feedbacks: string[] = []
  const unknownReport = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 10,
  }, async turn => {
    unknownCalls++
    if (turn.feedback) feedbacks.push(turn.feedback)
    return { name: 'bogus_tool', args: {} } as never
  })
  expect(unknownCalls).toBe(3)
  expect(unknownReport.status).toBe('unavailable')
  expect(feedbacks.some(msg => msg.includes('Unknown tool'))).toBe(true)

  let badReadCalls = 0
  const badReadReport = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 10,
  }, async () => {
    badReadCalls++
    if (badReadCalls === 1) return { name: 'search_library', args: { query: 'Raven Hill', plan: ['Find permit'] } } as never
    return { name: 'read_source', args: { source: 'S99', offset: 0 } } as never
  })
  expect(badReadCalls).toBe(7)
  expect(badReadReport.status).toBe('partial')
})
