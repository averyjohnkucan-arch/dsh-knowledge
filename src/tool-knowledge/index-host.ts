import { createHash, randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { KnowledgeService } from '../knowledge/index.js'
import type { SessionUser } from '../knowledge/auth/session.js'
import { estimateContextTokens } from '../knowledge/context-protocol.js'
import { ensureWellFormed } from '../knowledge/text-safety.js'
import { buildAutoRetrieveMessage } from './auto-retrieve.js'
import { chatReaderPattern, splitChatReaderEnabled, splitChatReaderRequired } from './chat-reader-admission.js'
import { MAX_INDEX_EVENTS, serveIndex, untilAbort, type Channel } from './index-channel.js'
import { readerSearchPolicy } from './reader-policy.js'
import {
  clipRange, portableEvidence, renderKnowledgeDocumentPage, renderKnowledgeSearchResult,
  SEARCH_RENDER_MAX_TOKENS, sourceLabel,
} from './render.js'
import { displayTokens } from './token-budget.js'
import { IndexResearchJobs } from './index-research-jobs.js'
import { ResearchOutputLimit, runResearch, type Decide, type ResearchStep } from './research.js'
import { indexerRoute, modelDecisions } from './research-tool.js'
import { requireDocumentEnabled } from './tool-access.js'

const SEARCH_TIMEOUT_MS = 60_000

const id = z.string().min(1).max(160)
const page = {
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}
const scope = z.array(id).max(128).optional()
const sessionSchema = z.object({ session: id })
const turnSchema = sessionSchema.extend({ run: z.string().regex(/^[a-f0-9]{64}$/) })

const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('health') }),
  sessionSchema.extend({ kind: z.literal('stopResearch'), stopId: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ kind: z.literal('usage'), origin: z.string().max(512) }),
  sessionSchema.extend({
    kind: z.literal('watch'),
    origin: z.string().max(512),
    message: id,
    rpc: id.optional(),
    reader: z.string().regex(chatReaderPattern).optional(),
    resumeJob: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  turnSchema.extend({
    kind: z.literal('context'),
    lifetime: z.string().uuid().optional(),
    delivered: z.boolean().optional(),
    text: z.string().max(16000),
  }),
  turnSchema.extend({ kind: z.literal('bases'), baseId: id.optional(), ...page }),
  turnSchema.extend({ kind: z.literal('documents'), baseId: id, ...page }),
  turnSchema.extend({
    kind: z.literal('search'),
    query: z.string().trim().min(1).max(2000),
    baseIds: scope,
    topK: z.number().int().min(1).max(8).optional(),
  }),
  turnSchema.extend({
    kind: z.literal('read'),
    documentId: id,
    index: z.number().int().nonnegative().max(10_000_000),
  }),
  turnSchema.extend({
    kind: z.literal('research'),
    question: z.string().trim().min(1).max(2000),
    baseIds: scope,
    activity: z.boolean().optional(),
    maxSteps: z.number().int().min(3).max(16).optional(),
    after: z.number().int().min(0).max(MAX_INDEX_EVENTS).optional(),
  }),
])

type IndexRequest = z.infer<typeof requestSchema>

export interface IndexReaderUser {
  readonly id: string
  readonly name?: string
  readonly kind?: string
  readonly directory?: { readonly userSid?: string }
}

export interface IndexChatReader {
  readonly user: IndexReaderUser
  readonly signal: AbortSignal
}

export interface IndexHostAuthExtension {
  mode?(): string
  sessionActive?(user: IndexReaderUser): boolean
  chatReaders?: { get(token: string): IndexChatReader | undefined }
}

export interface IndexHostServiceExtension {
  auth?: IndexHostAuthExtension
  serviceSignal?: AbortSignal
  citationOrigin?(): string | undefined
  beginInteractiveEmbedding?(id: string): void
  endInteractiveEmbedding?(id: string): void
  canAccessBase?(user: IndexReaderUser, baseId: string, signal: AbortSignal, strict?: boolean): Promise<boolean>
  canAccessDocument?(user: IndexReaderUser, docId: string, signal: AbortSignal, strict?: boolean): Promise<boolean>
  filterDocumentIds?(user: IndexReaderUser, docIds: string[], signal: AbortSignal, strict?: boolean): Promise<Set<string>>
  listBasesFor?(user: IndexReaderUser, baseIds?: readonly string[], signal?: AbortSignal): Promise<Array<{ id: string; description: string; documentCount: number; chunkCount: number }>>
  searchAuthorized?(user: IndexReaderUser, req: Parameters<KnowledgeService['search']>[0], options?: Parameters<KnowledgeService['search']>[1]): ReturnType<KnowledgeService['search']>
}

class Capacity {
  private used = 0
  private readonly waiting: Array<{ start(): void }> = []
  constructor(private readonly limit: number) {}

  hasCapacity(): boolean {
    return this.waiting.length === 0 && this.used < this.limit
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    if (this.waiting.length === 0 && this.used < this.limit) {
      this.used += 1
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          start: () => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          },
        }
        const onAbort = () => {
          const idx = this.waiting.indexOf(waiter)
          if (idx >= 0) this.waiting.splice(idx, 1)
          reject(signal!.reason)
        }
        this.waiting.push(waiter)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.used -= 1
      while (this.waiting.length && this.used < this.limit) {
        this.used += 1
        this.waiting.shift()!.start()
      }
    }
  }
}

function buildUsagePrompt(service: KnowledgeService): string {
  if (!service.isEnabled()) return ''
  const bases = service.resolveInvocationScope().enabled.filter(
    base => service.baseVisibleToService?.(base.id) !== false && service.getConfigFor(base.id).injectUsagePrompt !== false,
  )
  if (!bases.length) return ''
  const names: string[] = []
  let spent = 0
  for (const { name } of bases) {
    const label = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
    const cost = estimateContextTokens(label + ', ')
    if (!label || spent + cost > 160) continue
    names.push(label)
    spent += cost
  }
  const more = names.length < bases.length ? ' See knowledge_list_bases for the full list.' : ''
  return ensureWellFormed(names.length ? 'Available knowledge bases: ' + names.join(', ') + '.' + more : more.trim())
}

function expectedOrigin(ctx: Context, ext: IndexHostServiceExtension): string | undefined {
  if (typeof ext.citationOrigin === 'function') return ext.citationOrigin()
  const webServer = ctx.get('webServer') as { getOrigin?(): string | undefined } | undefined
  return process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN ?? webServer?.getOrigin?.()
}

function verifyReader(ext: IndexHostServiceExtension, token: string): IndexChatReader | undefined {
  if (!splitChatReaderEnabled() || !ext.auth?.chatReaders) return undefined
  if (ext.auth.mode?.() === 'none') return undefined
  const record = ext.auth.chatReaders.get(token)
  if (!record) return undefined
  if (ext.auth.sessionActive && !ext.auth.sessionActive(record.user)) return undefined
  return record
}

async function resolveScopeBases(
  service: KnowledgeService,
  ext: IndexHostServiceExtension,
  baseIds: string[] | undefined,
  reader: IndexReaderUser | undefined,
  signal: AbortSignal,
) {
  if (!service.isEnabled()) return []
  const enabled = service.resolveInvocationScope(baseIds).enabled
  if (!reader) {
    return enabled.filter(base => service.baseVisibleToService?.(base.id) !== false)
  }
  const eligible = enabled.filter(base => service.baseEligibleForReaderTools?.(base.id) !== false)
  if (!ext.canAccessBase) return eligible
  const checks = await Promise.all(eligible.map(async base => (
    await ext.canAccessBase!(reader, base.id, signal, true) ? base : undefined
  )))
  return checks.filter((base): base is NonNullable<typeof base> => base !== undefined)
}

async function executeSearchOrRead(
  service: KnowledgeService,
  ext: IndexHostServiceExtension,
  req: Extract<IndexRequest, { kind: 'search' | 'read' }>,
  signal: AbortSignal,
  reader?: IndexReaderUser,
): Promise<string> {
  const bases = (await resolveScopeBases(service, ext, req.kind === 'search' ? req.baseIds : undefined, reader, signal))
    .map(base => base.id)
  if (!bases.length) return reader ? 'No matching passages.' : 'No visible libraries.'

  if (req.kind === 'read') {
    let doc: ReturnType<KnowledgeService['getDocument']>
    if (reader) {
      if (ext.canAccessDocument && !await ext.canAccessDocument(reader, req.documentId, signal, true)) {
        return 'No matching passages.'
      }
      try {
        doc = service.getDocument(req.documentId, { includeChunks: false })
      } catch {
        return 'No matching passages.'
      }
    } else {
      if (service.documentVisibleToService?.(req.documentId) === false) {
        return 'No matching passages.'
      }
      doc = requireDocumentEnabled(service, req.documentId)
    }
    if (!bases.includes(doc.baseId)) return 'No matching passages.'
    const chunk = typeof service.chunkAtIndex === 'function'
      ? service.chunkAtIndex(req.documentId, req.index)
      : service.getDocument(req.documentId, { includeChunks: true }).chunks?.find(item => item.index === req.index)
    if (!chunk) return 'No matching passages.'
    const page = renderKnowledgeDocumentPage({
      title: doc.title,
      chunkCount: doc.chunkCount,
      chunks: [{ index: chunk.index, heading: chunk.heading, text: chunk.text, sourceSpans: chunk.sourceSpans }],
      processing: doc.processing,
      truncated: false,
    })
    const citation = service.citationFor?.({
      ...chunk,
      chunkId: chunk.id,
      docId: doc.id,
      documentTitle: doc.title,
      baseId: doc.baseId,
      processingRevision: chunk.processingRevision ?? doc.processing?.revision,
      score: 1,
    })
    if (!citation) return page
    const bodyStart = page.indexOf('\n') + 1
    const renderedChunk = ensureWellFormed(chunk.text)
    const completeSuffix = '\n\n[complete]'
    const chunkEnd = page.endsWith(completeSuffix) ? page.length - completeSuffix.length : -1
    const chunkPos = chunkEnd >= bodyStart && renderedChunk.length > 0 && page.slice(chunkEnd - renderedChunk.length, chunkEnd) === renderedChunk
      ? chunkEnd - renderedChunk.length
      : -1
    const span = chunkPos >= bodyStart
      ? `; span=${chunkPos - bodyStart}-${chunkEnd - bodyStart}`
      : ''
    return `${page}\n\nCite each passage with its supplied link.\n[chunk ${chunk.index}${span}] [${citation.label}](${citation.href})`
  }

  const searchFn = reader && ext.searchAuthorized
    ? ext.searchAuthorized.bind(ext, reader)
    : service.search.bind(service)
  const result = await searchFn(
    { query: req.query, baseIds: bases, topK: req.topK ?? 4 },
    {
      ...readerSearchPolicy(reader),
      ...(!reader && typeof service.documentVisibleToService === 'function'
        ? { accepts: (docId: string) => service.documentVisibleToService(docId) }
        : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]),
    },
  )
  let hits = result.hits
  if (reader && ext.filterDocumentIds && hits.length) {
    const allowed = await ext.filterDocumentIds(reader, hits.map(hit => hit.docId), signal, true)
    hits = hits.filter(hit => allowed.has(hit.docId))
  } else if (!reader && typeof service.documentVisibleToService === 'function' && hits.length) {
    hits = hits.filter(hit => service.documentVisibleToService(hit.docId))
  }
  signal.throwIfAborted()
  if (!hits.length) return 'No matching passages.'
  const baseNames = new Map(service.listBases().map(base => [base.id, base.name]))
  const citations = hits.map(hit => service.citationFor?.(hit))
  if (citations.some(Boolean)) {
    const guidance = 'Cite each passage with its supplied link.'
    const headerReserve = displayTokens(`${hits.length}/${hits.length} hits shown\n${guidance}\n\n`)
    let remaining = SEARCH_RENDER_MAX_TOKENS - headerReserve
    const lines: string[] = []
    for (const [index, hit] of hits.entries()) {
      const citation = citations[index]
      const label = sourceLabel(hit, baseNames.get(hit.baseId)).text
      const rankPrefix = `[${index + 1}] ${hit.score.toFixed(3)} `
      const frame = rankPrefix + portableEvidence(label, '', { start: hit.text.length, end: hit.text.length }, citation)
      const budget = Math.floor(remaining / (hits.length - index)) - displayTokens(frame + '\n\n')
      const range = clipRange(hit.text, req.query, Math.min(4000, Math.max(0, budget)))
      if (range.end <= range.start) continue
      const line = rankPrefix + portableEvidence(label, hit.text, range, citation)
      const cost = displayTokens(line + '\n\n')
      if (cost > remaining) continue
      lines.push(line)
      remaining -= cost
    }
    return lines.length
      ? ensureWellFormed(`${lines.length}/${hits.length} hits shown\n${guidance}\n\n${lines.join('\n\n')}`)
      : 'No matching passages.'
  }
  return renderKnowledgeSearchResult(
    { ...result, hits },
    baseId => baseNames.get(baseId),
    { maxTokens: SEARCH_RENDER_MAX_TOKENS, citationFor: hit => service.citationFor?.(hit) },
  )
}

function harnessDecisions(connection: Channel): Decide {
  let seq = 0
  // Keep exactly one outstanding read even when a viewer leaves mid-step.
  // An interrupted response cannot be used for a later attempt.
  let pending: Promise<Record<string, unknown>> | undefined
  return async (state, signal) => {
    const attempt = ++seq
    connection.send({ kind: 'decide', attempt, state })
    const pause = () => {
      if (!connection.signal.aborted) connection.send({ kind: 'pause', attempt })
    }
    signal.addEventListener('abort', pause, { once: true })
    try {
      for (;;) {
        pending ??= connection.read() as Promise<Record<string, unknown>>
        const next = await untilAbort(pending, signal)
        pending = undefined
        if (next.kind !== 'decision') throw new Error('Unexpected research response.')
        if (next.attempt !== attempt) continue
        if (next.truncated) throw new ResearchOutputLimit()
        if (next.failed) throw new Error('Harness model unavailable.')
        return next.action as Awaited<ReturnType<Decide>>
      }
    } finally {
      signal.removeEventListener('abort', pause)
    }
  }
}

export function indexHandler(ctx: Context) {
  const service = ctx.knowledge
  const ext = service as KnowledgeService & IndexHostServiceExtension
  const presence = service.chatPresence
  const durable = new IndexResearchJobs(service)
  const configuredSlots = Number(process.env.DSH_KNOWLEDGE_PLANNER_SLOTS)
  const slots = new Capacity(Number.isSafeInteger(configuredSlots) && configuredSlots > 0 ? configuredSlots : 2)
  const watchers = new Map<string, {
    run: string
    presenceRun: string | undefined
    signal: AbortSignal
    reader?: IndexChatReader
    supersede: () => void
  }>()
  const activeResearch = new Map<string, { session: string; stop: AbortController }>()

  return async (connection: Channel) => {
    let signal = ext.serviceSignal ? AbortSignal.any([connection.signal, ext.serviceSignal]) : connection.signal
    const parsed = requestSchema.safeParse(
      await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)])),
    )
    if (!parsed.success) {
      connection.send({ kind: 'error', code: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Invalid request.' })
      return
    }
    const req = parsed.data
    await untilAbort(service.whenReady(), signal)

    if (req.kind === 'health') return connection.send({ kind: 'health', version: 1 })
    if (req.kind === 'stopResearch') {
      const durableOutcome = await durable.cancel(req.session, req.stopId)
      if (durableOutcome !== 'unknown') return connection.send({ kind: durableOutcome })
      const key = `${req.session}:${req.stopId}`
      const running = activeResearch.get(key)
      if (running) {
        running.stop.abort()
        activeResearch.delete(key)
        return connection.send({ kind: 'stopped' })
      }
      return connection.send({ kind: 'finished' })
    }

    const send = (value: unknown) => connection.send({ kind: 'result', value })
    const allowedOrigin = expectedOrigin(ctx, ext)

    if (req.kind === 'usage') {
      if (allowedOrigin && req.origin !== allowedOrigin) throw new Error('Public origins must match.')
      return send(splitChatReaderRequired() ? '' : buildUsagePrompt(service))
    }

    if (req.kind === 'watch') {
      if (allowedOrigin && req.origin !== allowedOrigin) throw new Error('Public origins must match.')
      const reader = req.reader === undefined ? undefined : verifyReader(ext, req.reader)
      if (!reader && (req.reader !== undefined || splitChatReaderRequired())) {
        return connection.send({ kind: 'error', code: 'reader_required', message: 'Chat reader session unavailable.' })
      }
      const prior = watchers.get(req.session)
      if (prior) {
        if (prior.reader?.user.id !== reader?.user.id) throw new Error('Turn already running.')
        prior.supersede()
      }
      const own = new AbortController()
      signal = AbortSignal.any([signal, own.signal, ...(reader ? [reader.signal] : [])])
      const run = randomBytes(32).toString('hex')
      const sharedHardware = process.env.DSH_KNOWLEDGE_SHARED_HARDWARE === '1'
      let reservation: string | undefined
      let presenceRun: string | undefined
      let entry: {
        run: string
        presenceRun: string | undefined
        signal: AbortSignal
        reader?: IndexChatReader
        supersede: () => void
      } | undefined
      try {
        if (presence) {
          presence.begin(req.session, req.message, req.rpc, () => {
            if (!connection.signal.aborted && !own.signal.aborted) connection.send({ kind: 'cancel' })
          }, reader?.user.id)
          presenceRun = presence.currentRun(req.session)
        }
        if (req.resumeJob && (!reader || !presenceRun || !durable.canResume(req.resumeJob, presenceRun, reader))) {
          return connection.send({ kind: 'error', code: 'resume_denied', message: 'Cannot resume research job.' })
        }
        entry = { run, presenceRun, signal, reader, supersede: () => own.abort() }
        watchers.set(req.session, entry)
        connection.send({ kind: 'watching', run, sharedHardware })
        for (;;) {
          // Client sends keepalive pings every 60s; reclaim half-open sockets after 150s of silence.
          const frame = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(150_000)]))
          if (frame.kind === 'interactive' && sharedHardware) {
            if (!reservation) {
              reservation = 'bridge:' + run
              ext.beginInteractiveEmbedding?.(reservation)
            }
            continue
          }
          if (frame.kind !== 'ping') return
          connection.send({ kind: 'pong' })
        }
      } catch (error) {
        if (own.signal.aborted) return
        if (!connection.signal.aborted && reader?.signal.aborted) {
          connection.send({ kind: 'cancel' })
          return
        }
        throw error
      } finally {
        if (reservation) ext.endInteractiveEmbedding?.(reservation)
        if (entry && watchers.get(req.session) === entry) {
          watchers.delete(req.session)
          if (presence && presenceRun !== undefined && presence.currentRun(req.session) === presenceRun) {
            presence.end(req.session)
          }
        } else if (!entry && presence && presenceRun !== undefined && presence.currentRun(req.session) === presenceRun) {
          presence.end(req.session)
        }
      }
    }

    const watch = watchers.get(req.session)
    if (!watch || watch.run !== req.run) throw new Error('Expired research turn.')
    const reader = watch.reader?.user
    signal = AbortSignal.any([signal, watch.signal])
    const check = () => {
      signal.throwIfAborted()
      if (
        (!reader && splitChatReaderRequired()) ||
        watchers.get(req.session) !== watch ||
        (presence && watch.presenceRun !== undefined && presence.currentRun(req.session) !== watch.presenceRun) ||
        (reader && ext.auth?.sessionActive && !ext.auth.sessionActive(reader))
      ) {
        throw new Error('Expired research turn.')
      }
    }
    check()

    if (req.kind === 'bases') {
      if (!service.isEnabled()) throw new Error('Knowledge is disabled.')
      const visible = await resolveScopeBases(service, ext, undefined, reader, signal)
      check()
      const offset = req.offset ?? 0
      const limit = req.limit ?? 50
      if (req.baseId !== undefined) {
        if (!visible.some(base => base.id === req.baseId)) throw new Error('No visible library.')
        const outline = service.listBaseOutline(req.baseId)
        let allNodes = outline.nodes
        if (reader && ext.filterDocumentIds && allNodes.length) {
          const allowed = await ext.filterDocumentIds(reader, allNodes.map(node => node.docId), signal, true)
          check()
          const filtered: typeof allNodes = []
          const pendingDirs: Array<(typeof allNodes)[number]> = []
          for (const node of allNodes) {
            while (pendingDirs.length && pendingDirs[pendingDirs.length - 1]!.depth >= node.depth) pendingDirs.pop()
            if (node.type === 'directory') {
              if (allowed.has(node.docId)) {
                filtered.push(node)
                pendingDirs.length = 0
              } else {
                pendingDirs.push(node)
              }
            } else if (allowed.has(node.docId)) {
              if (pendingDirs.length) {
                filtered.push(...pendingDirs)
                pendingDirs.length = 0
              }
              filtered.push(node)
            }
          }
          allNodes = filtered
        } else if (!reader && typeof service.documentVisibleToService === 'function' && allNodes.length) {
          allNodes = allNodes.filter(node => service.documentVisibleToService(node.docId))
        }
        const nodes = allNodes.slice(offset, offset + limit)
        return send({ baseId: req.baseId, totalItems: allNodes.length, offset, limit, nodes })
      }
      const pageBases = visible.slice(offset, offset + limit)
      const pageIds = pageBases.map(base => base.id)
      const summaryList = pageIds.length === 0
        ? []
        : reader && ext.listBasesFor
          ? await ext.listBasesFor(reader, pageIds, signal)
          : service.listBases(pageIds, true)
      check()
      const summaries = new Map(summaryList.map(base => [base.id, base]))
      const items = pageBases.map(base => {
        const info = summaries.get(base.id)
        return {
          id: base.id,
          name: base.name,
          description: info?.description ?? '',
          documentCount: info?.documentCount ?? 0,
          chunkCount: info?.chunkCount ?? 0,
        }
      })
      return send({ totalItems: visible.length, offset, limit, bases: items })
    }

    if (req.kind === 'documents') {
      if (!service.isEnabled()) throw new Error('Knowledge is disabled.')
      const visible = await resolveScopeBases(service, ext, [req.baseId], reader, signal)
      check()
      if (!visible.some(base => base.id === req.baseId)) throw new Error('No visible library.')
      let docs = service.listDocuments(req.baseId)
      if (reader && ext.filterDocumentIds && docs.length) {
        const allowed = await ext.filterDocumentIds(reader, docs.map(doc => doc.id), signal, true)
        docs = docs.filter(doc => allowed.has(doc.id))
      } else if (!reader && typeof service.documentVisibleToService === 'function' && docs.length) {
        docs = docs.filter(doc => service.documentVisibleToService(doc.id))
      }
      check()
      const offset = req.offset ?? 0
      const limit = req.limit ?? 50
      return send({
        baseId: req.baseId,
        totalItems: docs.length,
        offset,
        limit,
        documents: docs.slice(offset, offset + limit).map(doc => ({
          id: doc.id, title: doc.title, sourceType: doc.sourceType, chunkCount: doc.chunkCount,
        })),
      })
    }

    if (req.kind === 'search' || req.kind === 'read') {
      const text = await executeSearchOrRead(service, ext, req, signal, reader)
      check()
      return send(text)
    }

    if (req.kind === 'context') {
      const historyId = req.lifetime ? JSON.stringify([req.session, req.lifetime, reader?.id]) : req.session
      let access: Parameters<typeof buildAutoRetrieveMessage>[5] = { portable: true }
      if (reader) {
        const visible = await resolveScopeBases(service, ext, undefined, reader, signal)
        check()
        const allowedBaseIds = new Set(visible.map(base => base.id))
        const searchFn = ext.searchAuthorized
          ? (searchReq: Parameters<KnowledgeService['search']>[0], opts?: Parameters<KnowledgeService['search']>[1]) =>
              ext.searchAuthorized!(reader, searchReq, { ...opts, ...readerSearchPolicy(reader) })
          : (searchReq: Parameters<KnowledgeService['search']>[0], opts?: Parameters<KnowledgeService['search']>[1]) =>
              service.search(searchReq, { ...opts, ...readerSearchPolicy(reader) })
        access = {
          portable: true,
          allowedBaseIds,
          localOnlyRerank: true,
          search: searchFn,
          ...(ext.filterDocumentIds
            ? { filterHitIds: (ids: readonly string[], sig: AbortSignal) => ext.filterDocumentIds!(reader, [...ids], sig, true) }
            : {}),
        }
      }
      const background = await buildAutoRetrieveMessage(
        service,
        { id: historyId, inject() {} },
        req.text,
        signal,
        undefined,
        access,
      )
      check()
      if (!background) return send(null)
      send(background.message)
      // Writing to the socket does not mean the agent accepted the message.
      const receipt = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      check()
      if (receipt.kind !== 'folded') return send(null)
      background.commit()
      return connection.send({ kind: 'committed' })
    }

    // req.kind === 'research'
    const bases = await resolveScopeBases(service, ext, req.baseIds, reader, signal)
    check()
    const indexerOnly = process.env.DSH_KNOWLEDGE_INDEXER_ONLY === '1'
    const durableReader = indexerOnly ? watch.reader : undefined
    if (!bases.length && !durableReader) return connection.send({ kind: 'disabled' })
    const config = typeof service.getConfig === 'function' ? service.getConfig() : undefined
    const harness = !indexerOnly && config?.researchPlacement === 'harness'
    let route: { provider: string; model: string } | undefined
    if (!harness) {
      try {
        route = indexerRoute()
      } catch {
        return connection.send({ kind: 'unconfigured' })
      }
    }
    const llm = ctx.get('llm' as never) as Pick<LlmRuntime, 'stream'> | undefined
    if (!harness && (!llm || !route)) return connection.send({ kind: 'unconfigured' })

    if (durableReader && watch.presenceRun) {
      const { user } = durableReader
      const principal = createHash('sha256')
        .update(JSON.stringify([user.kind ?? 'local', user.directory?.userSid ?? user.id]))
        .digest('hex')
      await durable.handle(
        connection,
        {
          ...req,
          turnId: watch.presenceRun,
          reader: durableReader,
          allowedBases: bases.map(base => base.id),
          markRunning: () => { presence?.research(req.session) },
        },
        signal,
        check,
        modelDecisions(llm!, route!, principal),
      )
      return
    }

    if (presence && !presence.claim(req.session)) return connection.send({ kind: 'duplicate' })
    let claimed = Boolean(presence)
    const releaseClaim = () => {
      if (claimed) {
        presence?.release(req.session)
        claimed = false
      }
    }

    const stopId = randomBytes(32).toString('hex')
    const jobId = randomBytes(32).toString('hex')
    const stopController = new AbortController()
    const key = `${req.session}:${stopId}`
    activeResearch.set(key, { session: req.session, stop: stopController })
    const jobSignal = AbortSignal.any([signal, stopController.signal])
    try {
      // Acquire a planner slot BEFORE sending `approve` so users are never
      // prompted to spend a credit while all investigation slots are full,
      // while preserving FIFO queueing and clean cancellation for waiting turns.
      const release = await slots.acquire(jobSignal)
      try {
        check()
        connection.send({ kind: 'approve', harness })
        const approved = await untilAbort(connection.read(), AbortSignal.any([jobSignal, AbortSignal.timeout(185_000)]))
        if (approved.kind !== 'confirm') {
          releaseClaim()
          if (approved.kind === 'decline') connection.send({ kind: 'declined' })
          return
        }
        check()
        const presenceRun = presence?.research(req.session, harness ? config?.researchDisconnectSeconds ?? 15 : undefined)
        claimed = false
        const startedAt = Date.now()
        const timeline: ResearchStep[] = []
        const journal = service.researchJournal
        const owner = reader?.id ?? ''
        const fingerprint = createHash('sha256')
          .update(JSON.stringify([req.session, req.question, bases.map(base => base.id).sort()]))
          .digest('hex')
        const stopDigest = createHash('sha256').update(stopId).digest('hex')
        journal?.admitResearchJob(
          { id: jobId, owner, fingerprint, deadline: 0, stopDigest },
          JSON.stringify({ timeline }),
          startedAt,
          'confirm',
        )
        const principal = createHash('sha256')
          .update(reader
            ? JSON.stringify([reader.kind ?? 'local', reader.directory?.userSid ?? reader.id])
            : JSON.stringify(['session', req.session]))
          .digest('hex')
        const decide = harness
          ? harnessDecisions(connection)
          : modelDecisions(llm!, route!, principal)
        let recheck: (() => Promise<void>) | undefined
        try {
          connection.send({ kind: 'progress', preview: harness ? 'Planning in Harness…' : 'Planning on the indexing server…' })
          const report = await runResearch(
            service,
            {
              question: req.question,
              baseIds: bases.map(base => base.id),
              maxSteps: req.maxSteps,
              presence: presenceRun,
              placement: harness ? 'harness' : 'indexer',
              reader: reader as SessionUser | undefined,
              agentId: req.session,
              signal: jobSignal,
              retainDeliveryCheck: verify => { recheck = verify },
              progress: (preview, step) => {
                check()
                if (step !== undefined) timeline.push(step)
                connection.send({ kind: 'progress', preview, step })
              },
              activity: preview => {
                check()
                connection.send({ kind: 'progress', preview })
              },
            },
            (turn, active, onOutput, onUsage) => {
              check()
              return decide(turn, active, onOutput, sample => {
                onUsage?.(sample)
                if (journal) {
                  try {
                    journal.recordResearchCall(jobId, {
                      queueMs: sample.queueMs ?? 0,
                      inferenceMs: null,
                      ...sample,
                      dispatched: true,
                    })
                  } catch { /* Telemetry must not interrupt verified research. */ }
                }
              })
            },
          )
          check()
          if (reader) await recheck?.()
          check()
          report.timeline = timeline
          report.elapsedMs = Math.max(0, Date.now() - startedAt)
          report.usageRecorded = report.status === 'complete'
            ? await service.tryRecordResearch(presenceRun?.runId ?? jobId, presenceRun?.userId() ?? reader?.id ?? null, jobSignal)
            : false
          journal?.saveResearchJob(jobId, JSON.stringify({ timeline, report }), Date.now(), report.status)
          send(report)
        } catch (error) {
          journal?.saveResearchJob(jobId, JSON.stringify({ timeline }), Date.now(), 'cancelled')
          throw error
        }
      } finally {
        release()
      }
    } finally {
      releaseClaim()
      activeResearch.delete(key)
    }
  }
}

export function registerIndexHost(ctx: Context): void {
  const socket = process.env.DSH_KNOWLEDGE_INDEX_SOCKET
  if (!socket) return
  ctx.effect(() => {
    const ready = serveIndex(socket, indexHandler(ctx))
    void ready.catch(error => ctx.logger('knowledge').error('Cannot start index connection', error))
    return async () => {
      const stop = await ready
      await stop()
    }
  }, 'knowledge: private index connection')
}
