import type { Context } from '@deepseek-ai/cordis'
import { splitChatReaderEnabled } from '../knowledge/auth/chat-reader.js'
import { registerMath } from './research-math.js'
import { COMBINED_ONLY_READER_TOOLS, SHARED_READER_TOOLS } from './reader-tools.js'

// Profile opt-in. Do not turn on any web provider or alter its permission
// policy. The research confirmation is handled by the host, not an LLM tool.
// The Knowledge names come from one shared contract; a split bridge must not
// advertise a combined-only tool that its channel never registers.
function readerToolSet(bridge: boolean): Set<string> {
  return new Set([
    ...SHARED_READER_TOOLS,
    ...(bridge ? [] : COMBINED_ONLY_READER_TOOLS),
    'web_search', 'web_fetch', 'knowledge_math',
  ])
}
const optionalContext = new Set(['time-context', 'skill-catalog'])
const workspaceSections = new Set(['context:file-reference', 'ui:deliverable-file-references', 'harness:source'])
const defaultCodingRole = /^You are a coding agent powered by [^\r\n]+ model\.$/

const researchRole = [
  'You are a knowledge base retrieval system. Your sole purpose is to retrieve, verify and explain information from the internal library and conduct Deep Research.',
  'Use the source documents as ground truth. Verify factual claims against relevant passages and cite them inline. If you cannot verify an answer, explain what is missing. Never fill gaps from memory.',
  'Greet people naturally and offer library search or Deep Research. For unrelated requests, including writing code, redirect to those services. You can look up technical documentation and calculate results from evidence.',
].join(' ')

export function registerResearchMode(ctx: Context, bridge?: { publicOrigin: string; chatReaders: boolean }) {
  const researchOnly = process.env.DSH_KNOWLEDGE_RESEARCH_ONLY === '1'
  ctx.on('connection/request', async (req, res, next) => {
    const path = req.url?.split('?')[0]
    // The Harness and indexer can be on separate hosts. This capability is
    // independent of anonymous reader access on the indexer.
    if (req.method === 'GET' && path === '/api/knowledge/research-mode') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ researchOnly, bridge, ...(!bridge && splitChatReaderEnabled() && { chatReaders: true }) }))
      return
    }
    if (!researchOnly || !path || !/^\/api\/session\/upload(?:File(?:Binary)?|Image(?:Stream)?)$/.test(path)) return next()
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'File uploads are disabled in research mode.' }))
  })
  if (!researchOnly) return
  const readerTools = readerToolSet(!!bridge)
  registerMath(ctx)
  ctx.systemPrompt.section({ name: 'knowledge:role', order: 5, text: researchRole, interpolate: false })
  ctx.on('agent/created', async ({ agent }) => {
    const allow = [...readerTools].filter(name => ctx.tools.get(name, agent))
    agent.ctx.tools.restrict({ allow })
  })
  // Locally registered tools can be exempt from inherited restrictions.
  ctx.tools.guard(exec => readerTools.has(exec.name) ? undefined : 'This chat only offers research tools.')
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const prompt = await next()
    return { ...prompt, sections: prompt.sections.filter(({ name, text }) => {
      // Keep custom deployment policies. Only retire the stock Harness persona.
      if (name === 'deployment:persona-prefix' && defaultCodingRole.test(text.trim())) return false
      if (workspaceSections.has(name)) return false
      return !name.startsWith('tool:') || readerTools.has(name.slice(5))
    }) }
  })
  ctx.on('agent/pre-step', async (_input, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const messages = decision.messages.filter(({ source }) => !optionalContext.has(source.kind))
    // Partition just the new batch. The host persists changed runtime snapshots
    // once. Never rewrite the cached history or move evidence across turns.
    if (!messages.some(m => m.source.kind === 'user')) return { ...decision, messages }
    const isRuntime = (m: { source: { kind: string } }) => m.source.kind === 'runtime-context'
    const runtime = messages.filter(isRuntime)
    return { ...decision, messages: [...runtime, ...messages.filter(m => !isRuntime(m))] }
  }, { prepend: true })
}
