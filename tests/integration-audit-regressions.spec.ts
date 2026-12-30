/**
 * Cross-PR integration regression tests covering browser bundle safety,
 * index-host ACLs & capacity gating, filterDocumentIds base checks,
 * HTTP route ACL/redaction/scoping, thin-bridge research confirmation,
 * OCR page-marker forwarding & token release, and ResearchRow/research.ts citation URLs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { createHash } from 'node:crypto'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { indexHandler } from '../src/tool-knowledge/index-host.js'
import { exchange } from '../src/tool-knowledge/index-channel.js'
import { registerBridge } from '../src/bridge.js'
import { runResearch } from '../src/tool-knowledge/research.js'
import { render as renderResearch } from '../src/tool-knowledge/research-tool.js'
import { ollamaBase } from '../src/knowledge/ollama.js'
import { InvalidRequestError } from '../src/knowledge/service-errors.js'
import { clearPageTokens, createPageToken, pageMarker, releaseMarkedPageTokens, splitMarkedPages } from '../src/knowledge/page-markers.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  clearPageTokens()
  while (cleanups.length > 0) await cleanups.pop()!()
})

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let value: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => value, set: async (next: unknown) => { value = next } },
    table: (name: string) => tables[name as keyof typeof tables],
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

async function startAdFixture() {
  const root = await mkdtemp(join(tmpdir(), 'kb-audit-reg-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const usersFile = join(root, 'users.json')
  const policyFile = join(root, 'policy.json')
  await writeFile(usersFile, JSON.stringify({
    users: {
      alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/allowed.md'] },
      syncer: { password: 'syncer-password', groups: ['KB-Readers', 'KB-Syncers'], paths: ['Engineering', 'Engineering/allowed.md'] },
      bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
    },
  }))
  await writeFile(policyFile, JSON.stringify({
    read: ['KB-Readers'],
    settings: ['KB-Admins'],
    sync: ['KB-Admins', 'KB-Syncers'],
    models: ['KB-Admins'],
    policy: ['KB-Admins'],
  }))

  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config),
    embeddingProvider: 'none',
    embeddingModel: '',
    chunkStorePath: join(root, 'chunks.sqlite'),
    authMode: 'ad',
    adBackend: 'mock',
    adMockFile: usersFile,
    adGroupPolicyFile: policyFile,
  })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('Expected prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing server address')
  const baseUrl = `http://127.0.0.1:${address.port}/knowledge`
  cleanups.push(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    await fiber.dispose()
  })

  const call = async <T = unknown>(
    method: string,
    path: string,
    options: { body?: unknown; cookie?: string } = {},
  ) => {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    let data: { ok: boolean; value?: T; error?: { code: string; message: string } } | undefined
    try { data = JSON.parse(text) as { ok: boolean; value?: T; error?: { code: string; message: string } } } catch { /* ignore */ }
    return { status: response.status, headers: response.headers, data, text }
  }

  const login = async (username: string, password: string) => {
    const res = await call('POST', '/auth/login', { body: { username, password } })
    expect(res.status).toBe(200)
    const cookie = res.headers.getSetCookie().find(h => h.startsWith('dsh_kb_session='))?.split(';')[0] ?? ''
    const readerCookie = res.headers.getSetCookie().find(h => h.startsWith('dsh_kb_chat_reader='))?.split(';')[0] ?? ''
    return { cookie, readerToken: readerCookie.replace('dsh_kb_chat_reader=', '') }
  }

  return { root, ctx, service, call, login }
}

describe('Browser bundle & minimal Cordis context safety (Issue #1 & #8)', () => {
  it('loads lib/client.js without a global `process` and executes apply() without ctx.inject', async () => {
    const bundle = await readFile(join(process.cwd(), 'lib/client.js'), 'utf8')
    let registeredFactory: ((req: (id: string) => unknown) => Record<string, unknown>) | undefined
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load({ factory }: { factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            registeredFactory = factory
          },
        },
        addEventListener() {},
        removeEventListener() {},
        location: { origin: 'http://127.0.0.1:4173', pathname: '/', search: '' },
      },
      document: {
        addEventListener() {},
        removeEventListener() {},
        getElementById: () => null,
        createElement: () => ({ setAttribute() {}, style: {}, textContent: '' }),
        head: { appendChild() {} },
        visibilityState: 'visible',
      },
      globalThis: {} as Record<string, unknown>,
      URL,
      URLSearchParams,
      Map,
      Set,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console,
    }
    sandbox.globalThis = sandbox
    // Deliberately omit `process` from the VM context!
    vm.runInNewContext(bundle, sandbox)
    expect(registeredFactory).toBeTypeOf('function')

    const stubModule = () => ({})
    const exports = registeredFactory!((id: string) => {
      if (id === 'react') return { memo: (c: unknown) => c, forwardRef: (c: unknown) => c, createElement: () => null, useState: () => [null, () => {}], useEffect: () => {}, useRef: () => ({ current: null }), useCallback: (fn: unknown) => fn, useMemo: (fn: () => unknown) => fn(), useLayoutEffect: () => {}, useSyncExternalStore: () => null, createContext: () => ({ Provider: () => null }), useContext: () => () => '' }
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: () => null }
      return stubModule()
    }) as { apply(ctx: unknown): void }

    const registeredSlots: Array<{ id?: string; key?: string; name?: string; select?: unknown; priority?: unknown; order?: unknown }> = []
    const services: Record<string, unknown> = {
      slots: {
        inject(_name: string, cb: () => void) { cb() },
        register(opts: { id?: string; key?: string; name?: string; select?: unknown; priority?: unknown; order?: unknown }) {
          if (opts.name === 'conversation.composer' && opts.select === undefined) {
            throw new Error(`chain slot "${opts.name}" requires options.select`)
          }
          registeredSlots.push(opts)
          return () => {}
        },
      },
      locale: { register: () => () => {}, bind: () => (k: string) => k },
    }
    // Note: no `inject` method on `ctx` (matches benchmark-panel.mjs)!
    expect(() => exports.apply({ get: (k: string) => services[k], effect() {} })).not.toThrow()
    const chatSlot = registeredSlots.find(s => s.id === 'knowledge-chat-view')
    expect(chatSlot?.name).toBe('conversation.input.dock')
    const composerSlots = registeredSlots.filter(s => s.name === 'conversation.composer')
    expect(composerSlots).toHaveLength(1)
    expect(composerSlots[0]?.select).toBeTypeOf('function')
    expect(composerSlots[0]?.priority).toBe(-100)
  })
})

describe('filterDocumentIds, index-host ACLs & slots-before-approve (Issues #2, #5, #7)', () => {
  it('enforces canAccessBase in filterDocumentIds, filters outline & context hits by reader ACL, and enforces readerSearchPolicy', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_CHAT_READERS', '1')
    const { ctx, service, login } = await startAdFixture()

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const hr = await service.createBase({
      name: 'HR',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: 'open' } },
    })
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'zephyr telemetry alpha protocol' })
    const deniedDoc = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'zephyr telemetry classified budget' })
    const hrDoc = await service.addTextDocument({ baseId: hr.id, title: 'payroll.md', content: 'zephyr telemetry executive salary' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/secret.md', sourceHash: hash })
    // HR doc has no sourcePath so allowedRows alone would allow it, but HR base is denied by canAccessBase!
    await store.putDocument({ ...store.getDocument(hrDoc.id)!, sourceType: 'text' })

    const aliceAuth = await login('alice', 'alice-password')
    const readerRec = service.auth.chatReaders.get(aliceAuth.readerToken)
    expect(readerRec).toBeDefined()

    // Issue #5: filterDocumentIds MUST check canAccessBase first (hrDoc must NOT pass).
    const filtered = await service.filterDocumentIds(readerRec!.user, [allowedDoc.id, deniedDoc.id, hrDoc.id])
    expect(filtered.has(allowedDoc.id)).toBe(true)
    expect(filtered.has(deniedDoc.id)).toBe(false)
    expect(filtered.has(hrDoc.id)).toBe(false)

    // Wire indexHandler over in-memory duplex exchange.
    const handle = indexHandler(ctx)
    const searchSpy = vi.spyOn(service, 'searchAuthorized')

    // Establish watch with alice's chat reader token.
    const run = 'a'.repeat(64)
    const watchAbort = new AbortController()
    let runId = run
    const watchReady = new Promise<void>(resolve => {
      void exchange(handle, watchAbort.signal, async client => {
        client.send({ kind: 'watch', session: 'sess-acl', origin: 'https://kb.example', message: 'm1', reader: aliceAuth.readerToken })
        const started = await client.read() as { kind: string; run?: string }
        expect(started.kind).toBe('watching')
        runId = started.run!
        resolve()
        await new Promise<void>(r => watchAbort.signal.addEventListener('abort', () => r(), { once: true }))
      }).catch(() => {})
    })
    await watchReady

    try {
      // Issue #5: req.kind === 'bases' with baseId filters deniedDoc from outline!
      const outlineRes = await exchange(handle, AbortSignal.timeout(5000), async client => {
        client.send({ kind: 'bases', session: 'sess-acl', run: runId, baseId: eng.id })
        return client.read() as Promise<{ kind: string; value: { totalItems: number; nodes: Array<{ docId: string; title: string }> } }>
      })
      expect(outlineRes.kind).toBe('result')
      expect(outlineRes.value.nodes.map(n => n.docId)).toEqual([allowedDoc.id])
      expect(outlineRes.value.totalItems).toBe(1)

      // Issue #2: req.kind === 'search' passes readerSearchPolicy (freshPermissions: true, rerank: 'local-only').
      const searchRes = await exchange(handle, AbortSignal.timeout(5000), async client => {
        client.send({ kind: 'search', session: 'sess-acl', run: runId, query: 'zephyr telemetry' })
        return client.read() as Promise<{ kind: string; value: string }>
      })
      expect(searchRes.kind).toBe('result')
      expect(searchRes.value).toContain('alpha protocol')
      expect(searchRes.value).not.toContain('classified budget')
      expect(searchRes.value).not.toContain('executive salary')
      expect(searchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'alice' }),
        expect.anything(),
        expect.objectContaining({ freshPermissions: true, rerank: 'local-only' }),
      )

      // Issue #2: req.kind === 'context' enforces reader ACLs and never leaks deniedDoc or hrDoc!
      const contextRes = await exchange(handle, AbortSignal.timeout(5000), async client => {
        client.send({ kind: 'context', session: 'sess-acl', run: runId, text: 'Tell me about zephyr telemetry policy' })
        const msg = await client.read() as { kind: string; value: { content?: Array<{ text?: string }> } | null }
        if (msg.value) {
          client.send({ kind: 'folded' })
          await client.read()
        }
        return msg
      })
      const contextText = JSON.stringify(contextRes.value ?? '')
      expect(contextText).not.toContain('classified budget')
      expect(contextText).not.toContain('executive salary')
    } finally {
      watchAbort.abort()
    }
  })

  it('rejects thin-bridge knowledge_research without userQuestions approval and rejects busy slots before approve (Issue #7)', async () => {
    const tools: Array<{ name: string; execute: (args: any, exec: any) => Promise<any> }> = []
    const listeners = new Map<string, (...args: any[]) => any>()
    let sentConfirm = false
    let sentDecline = false
    const mockEndpoint = async (server: import('../src/tool-knowledge/index-channel.js').Channel) => {
      const req = await server.read() as { kind: string }
      if (req.kind === 'watch') {
        server.send({ kind: 'watching', run: 'b'.repeat(64) })
        await new Promise(() => {})
      }
      if (req.kind === 'research') {
        server.send({ kind: 'approve', durable: true, stopId: 'c'.repeat(64), jobId: 'd'.repeat(64), harness: false })
        const reply = await server.read() as { kind: string }
        if (reply.kind === 'confirm') sentConfirm = true
        if (reply.kind === 'decline') sentDecline = true
        server.send({ kind: 'declined' })
      }
    }
    const ctx = {
      get(name: string) {
        if (name === 'userQuestions') return undefined
        return undefined
      },
      on(event: string, fn: (...args: any[]) => any) { listeners.set(event, fn); return () => {} },
      effect() {},
      systemPrompt: { section() {} },
      tools: { register(tool: any) { tools.push(tool) } },
    }
    registerBridge(ctx as never, mockEndpoint, 'https://kb.example')
    // Start a turn via agent/pre-step so client has an active watcher.
    const preStep = listeners.get('agent/pre-step')!
    const userMsg = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
    await preStep({ agent: { id: 'a-bridge' }, messages: [userMsg], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [userMsg] }))

    const researchTool = tools.find(t => t.name === 'knowledge_research')!
    const out = await researchTool.execute(
      { question: 'Check secret' },
      { agent: { id: 'a-bridge' }, callId: 'call-1', signal: new AbortController().signal },
    )
    expect(sentConfirm).toBe(false)
    expect(sentDecline).toBe(true)
    expect(out.status).toBe('unavailable')
  })

  it('holds approve until a planner slot is available when slots are occupied (Issue #7)', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_PLANNER_SLOTS', '1')
    vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_MODEL', 'test-model')
    const { ctx, service } = await startAdFixture()
    const base = await service.createBase({ name: 'Public', config: { shared: true } })
    await service.addTextDocument({ baseId: base.id, title: 'doc.txt', content: 'hello world' })
    let releaseFirstLlm!: () => void
    let callCount = 0
    const firstLlmStarted = new Promise<void>(resolve => {
      ctx.provide('llm' as never, {
        async *stream() {
          const idx = callCount++
          if (idx === 0) {
            resolve()
            await new Promise<void>(r => { releaseFirstLlm = r })
            yield {
              type: 'block-end',
              index: 0,
              block: { type: 'tool-call', id: 'tc-1', name: 'search_library', arguments: JSON.stringify({ query: 'hello', plan: ['Find hello'] }) },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: 'tc-2',
              name: 'finish_research',
              arguments: JSON.stringify({ findings: [{ source: 'S1', claim: 'Greeting', quote: 'hello world' }], gaps: [] }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        },
      } as never)
    })

    const handle = indexHandler(ctx)
    const watchAbort = new AbortController()
    let run1 = ''
    let run2 = ''
    const startWatch = (session: string, onRun: (r: string) => void) => new Promise<void>(resolve => {
      void exchange(handle, watchAbort.signal, async client => {
        client.send({ kind: 'watch', session, origin: 'https://kb.example', message: 'm-' + session })
        const ack = await client.read() as { kind: string; run?: string }
        expect(ack.kind).toBe('watching')
        onRun(ack.run!)
        resolve()
        await new Promise<void>(r => watchAbort.signal.addEventListener('abort', () => r(), { once: true }))
      }).catch(() => {})
    })
    await Promise.all([startWatch('s-slot-1', r => { run1 = r }), startWatch('s-slot-2', r => { run2 = r })])

    try {
      const firstRun = exchange(handle, AbortSignal.timeout(5000), async client => {
        client.send({ kind: 'research', session: 's-slot-1', run: run1, question: 'First?', baseIds: [base.id] })
        const ack = await client.read() as { kind: string }
        expect(ack.kind).toBe('approve')
        client.send({ kind: 'confirm' })
        for (;;) {
          const pkt = await client.read() as { kind: string; value?: unknown }
          if (pkt.kind === 'result') return pkt.value
        }
      })
      await firstLlmStarted

      // Second concurrent research request must NOT receive `approve` while slot 1 is occupied!
      let secondReceivedApprove = false
      const secondAbort = new AbortController()
      const secondRun = exchange(handle, secondAbort.signal, async client => {
        client.send({ kind: 'research', session: 's-slot-2', run: run2, question: 'Second?', baseIds: [base.id] })
        const ack = await client.read() as { kind: string }
        if (ack.kind === 'approve') secondReceivedApprove = true
        return ack
      }).catch(() => 'aborted')

      await new Promise(resolve => setTimeout(resolve, 60))
      expect(secondReceivedApprove).toBe(false)
      secondAbort.abort()
      expect(await secondRun).toBe('aborted')

      releaseFirstLlm()
      await firstRun
    } finally {
      watchAbort.abort()
    }
  })
})

describe('HTTP route ACLs, redaction, scoping & chatPresence userId (Issues #6 & #8)', () => {
  it('enforces ACLs, redaction, caller-scoped receipts/notifications/usage, models permission on /ocr/*, and passes user.id to chatPresence', async () => {
    const { service, call, login } = await startAdFixture()
    const eng = await service.createBase({
      name: 'Engineering',
      config: {
        smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' },
        sharepoint: {
          target: 'https://contoso.sharepoint.com/sites/eng',
          driveId: 'drive-1',
          deltaToken: 'secret-delta-token',
          deltaLink: 'https://graph.microsoft.com/secret-delta-link',
          continuation: {
            path: '/secret-cont',
            offset: 1,
            cycle: { anchor: 'a', distance: 0, span: 1 },
            retry: false,
            directorySids: false,
          },
          reconciliation: 'secret-recon',
        },
      },
    })
    const hr = await service.createBase({
      name: 'HR',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: 'open' } },
    })

    const alice = await login('alice', 'alice-password')
    const syncer = await login('syncer', 'syncer-password')
    const bob = await login('bob', 'bob-password')

    // 6.1: GET /pipeline?baseId=... returns 404 on denied HR base; non-sync reader on Eng gets redacted job details.
    expect((await call('GET', `/pipeline?baseId=${hr.id}`, { cookie: alice.cookie })).status).toBe(404)
    const pipeRes = await call<{ embedding: { canRepair?: boolean } }>('GET', `/pipeline?baseId=${eng.id}`, { cookie: alice.cookie })
    expect(pipeRes.status).toBe(200)
    expect(pipeRes.data?.value?.embedding.canRepair).toBe(false)

    // 6.3: /import-directory/:jobId and /reindex/:jobId return 404 when job is missing or denied.
    expect((await call('GET', '/import-directory/nonexistent-job', { cookie: syncer.cookie })).status).toBe(404)
    expect((await call('POST', '/import-directory/nonexistent-job/cancel', { cookie: syncer.cookie, body: {} })).status).toBe(404)
    expect((await call('GET', '/reindex/nonexistent-job', { cookie: syncer.cookie })).status).toBe(404)
    expect((await call('POST', '/reindex/nonexistent-job/cancel', { cookie: syncer.cookie, body: {} })).status).toBe(404)

    // 6.4: GET /usage/research rejects querying another user's usage for non-admin, defaults to self.
    expect((await call('GET', '/usage/research?userId=bob', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/usage/research', { cookie: alice.cookie })).status).toBe(200)
    expect((await call('GET', '/usage/research?userId=alice', { cookie: bob.cookie })).status).toBe(200)

    // 6.5: Caller-scoped receipts — bob's receipt is invisible to alice.
    const opId = 'op_1234567890abcdef'
    await service.maintenance.run(JSON.stringify(['operations', 'bob']), opId, async () => ({ path: '/secret/export.tar.7z' }), 'export')
    const alicePoll = await call<{ state: string }>('GET', `/operations/${opId}`, { cookie: alice.cookie })
    expect(alicePoll.status).toBe(200)
    expect(alicePoll.data?.value).toEqual({ state: 'unknown' })
    const bobPoll = await call<{ state: string }>('GET', `/operations/${opId}`, { cookie: bob.cookie })
    expect(bobPoll.status).toBe(200)
    expect(bobPoll.data?.value?.state).toBe('completed')

    // 6.6: Notifications are caller-scoped.
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    store.addNotification({ id: 'n-bob', userId: 'bob', kind: 'export', title: 'Bob export', body: 'Private', at: Date.now() })
    store.addNotification({ id: 'n-alice', userId: 'alice', kind: 'export', title: 'Alice note', body: 'Own', at: Date.now() })
    const aliceNotes = await call<Array<{ id: string }>>('GET', '/notifications', { cookie: alice.cookie })
    expect(aliceNotes.data?.value?.map(n => n.id)).toEqual(['n-alice'])
    // Alice cannot mark Bob's notification read.
    await call('POST', '/notifications/n-bob/read', { cookie: alice.cookie, body: {} })
    expect(service.notifications('bob').find(n => n.id === 'n-bob')?.read).toBe(false)

    // 6.7: /ocr/* mutations require 'models' permission (403 for read-only alice).
    expect((await call('POST', '/ocr/install', { cookie: alice.cookie, body: {} })).status).toBe(403)
    expect((await call('POST', '/ocr/install/cancel', { cookie: alice.cookie, body: {} })).status).toBe(403)
    expect((await call('DELETE', '/ocr/remove', { cookie: alice.cookie, body: { root: '/x', revision: 'a'.repeat(64) } })).status).toBe(403)

    // 6.8: GET /bases/:baseId/sharepoint/status redacts deltaToken/deltaLink/continuation/reconciliation for non-settings users.
    const spAlice = await call<{ source?: Record<string, unknown> }>('GET', `/bases/${eng.id}/sharepoint/status`, { cookie: alice.cookie })
    expect(spAlice.status).toBe(200)
    expect(spAlice.text).not.toContain('secret-delta-token')
    expect(spAlice.text).not.toContain('secret-delta-link')
    expect(spAlice.text).not.toContain('secret-cont')
    expect(spAlice.text).not.toContain('secret-recon')
    const spBob = await call<{ source?: Record<string, unknown> }>('GET', `/bases/${eng.id}/sharepoint/status`, { cookie: bob.cookie })
    expect(spBob.status).toBe(200)
    expect(spBob.data?.value?.source?.deltaToken).toBe('secret-delta-token')

    // Issue #8: POST /chat-view passes authenticated user.id (not null) to chatPresence.observe.
    const observeSpy = vi.spyOn(service.chatPresence, 'observe').mockResolvedValue(undefined)
    const cv = await call('POST', '/chat-view', {
      cookie: alice.cookie,
      body: { session: 's1', page: 'p1', sequence: 1, action: 'submit' },
    })
    expect(cv.status).toBe(200)
    expect(observeSpy).toHaveBeenCalledWith(expect.anything(), 'alice', expect.anything())
    observeSpy.mockRestore()
  })
})

describe('Page-marker token release & research.ts citation href (Issues #10 & #11)', () => {
  it('releases consumed page-marker tokens via releaseMarkedPageTokens', () => {
    const token = createPageToken()
    const marked = `${pageMarker(1, token)}\nPage one text`
    expect(splitMarkedPages(marked)).toEqual([{ pageIndex: 0, text: 'Page one text' }])
    releaseMarkedPageTokens(marked)
    expect(splitMarkedPages(marked)).toBeUndefined()
  })

  it('populates passage.href via service.citationFor / citationPathFor in runResearch', async () => {
    const mockHit = {
      chunkId: 'chunk-1', docId: 'doc-1', baseId: 'b1', documentTitle: 'Policy.pdf',
      text: 'The deadline is May 10, 2026.', score: 0.95, index: 0,
    }
    const fakeService = {
      serviceSignal: new AbortController().signal,
      isEnabled: () => true,
      omittedFor: () => new Set<string>(),
      resolveInvocationScope: () => ({ enabled: [{ id: 'b1', name: 'Main' }], all: [{ id: 'b1', name: 'Main' }] }),
      listBases: () => [{ id: 'b1', name: 'Main' }],
      getConfig: () => ({ topK: 6 }),
      getConfigFor: () => ({ topK: 6 }),
      search: async () => ({ hits: [mockHit], mode: 'lexical', total: 1, query: 'deadline' }),
      getDocumentHeader: () => ({ id: 'doc-1', baseId: 'b1', title: 'Policy.pdf', chunkCount: 1, sourceType: 'file', createdAt: 1 }),
      documentReadGuard: () => () => true,
      chunkAtIndex: () => ({ id: 'chunk-1', docId: 'doc-1', baseId: 'b1', index: 0, text: mockHit.text }),
      researchEvidenceStamp: () => 'stamp-1',
      citationFor: () => ({ href: 'https://kb.example/knowledge/documents/doc-1?chunk=chunk-1&page=1', label: 'Policy.pdf, p. 1' }),
    }
    const steps: Array<{ passages: Array<{ href?: string }> }> = []
    let turn = 0
    await runResearch(
      fakeService as never,
      {
        question: 'When is the deadline?',
        baseIds: ['b1'],
        maxSteps: 3,
        signal: new AbortController().signal,
        progress: (_preview, step) => { if (step) steps.push(step) },
      },
      async () => {
        if (turn++ === 0) return { name: 'search_library', args: { query: 'deadline', plan: ['Find deadline'] } }
        return { name: 'finish_research', args: { findings: [{ source: 'S1', claim: 'May 10, 2026', quote: 'The deadline is May 10, 2026.' }], gaps: [] } }
      },
    )
    const searchStep = steps.find(s => s.passages.length > 0)
    expect(searchStep?.passages[0]?.href).toBe('https://kb.example/knowledge/documents/doc-1?chunk=chunk-1&page=1')
  })
})

describe('Audit #2A regressions: Thin-bridge research contract, Base ACLs & Ollama SSRF (#2, #5, #6)', () => {
  it('routes thin-bridge knowledge_research through real runResearch with reader ACLs, verified quotes, journal, and schema-valid output (#2)', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_CHAT_READERS', '1')
    vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_MODEL', 'planner-v1')
    const { ctx, service, login } = await startAdFixture()

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'Project Orion launches on November 12.' })
    const deniedDoc = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'Project Orion secret budget is $99M.' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('orion').digest('hex')
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/secret.md', sourceHash: hash })

    const alice = await login('alice', 'alice-password')
    let stepNum = 0
    let enforceNoSecret = true
    ctx.provide('llm' as never, {
      async *stream(opts: { messages: Array<{ content: Array<{ text: string }> }> }) {
        const turn = JSON.parse(opts.messages[0]!.content[0]!.text) as { plan: string[]; evidence: Array<{ source: string; text: string }> }
        if (enforceNoSecret) {
          // Denied document must NEVER enter planner evidence for Alice!
          expect(JSON.stringify(turn.evidence)).not.toContain('$99M')
        }
        if (stepNum++ === 0) {
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id: 'c1', name: 'search_library', arguments: JSON.stringify({ query: 'Project Orion', plan: ['When does Orion launch?'] }) },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const orionSource = turn.evidence.find(item => item.text.includes('November 12'))?.source ?? 'S1'
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'c2',
            name: 'finish_research',
            arguments: JSON.stringify({
              findings: [{ source: orionSource, claim: 'Orion launches November 12', quote: 'Project Orion launches on November 12.' }],
              gaps: [],
            }),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as never)

    const handle = indexHandler(ctx)
    const tools: Array<{ name: string; output?: { render?: (a: unknown, r: unknown) => unknown; presentationMeta?: (a: unknown, r: unknown) => unknown }; execute: (args: any, exec: any) => Promise<any> }> = []
    const listeners = new Map<string, (...args: any[]) => any>()
    const bridgeCtx = {
      get(name: string) {
        if (name === 'userQuestions') {
          return {
            async ask() {
              return { answers: [{ id: 'knowledge.research.credit', selected: ['Confirm'] }] }
            },
          }
        }
        return undefined
      },
      on(event: string, fn: (...args: any[]) => any) { listeners.set(event, fn); return () => {} },
      effect() {},
      systemPrompt: { section() {} },
      tools: { register(tool: any) { tools.push(tool) } },
    }
    registerBridge(bridgeCtx as never, handle, 'https://kb.example')
    const preStep = listeners.get('agent/pre-step')!
    const userMsg = { id: 'm-research', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'When does Orion launch?' }] }
    // Attach reader token via bridge HTTP endpoint or direct watch? Pre-step starts watch without reader when DSH_KNOWLEDGE_REQUIRE_READER is unset;
    // test with explicit reader by sending it via chat-reader header? Even better: test BOTH authenticated reader via IndexClient and bridge tool execution!
    await preStep({ agent: { id: 'a-orion' }, messages: [userMsg], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [userMsg] }))

    // Also verify reader ACLs through direct authenticated watch with alice's reader token:
    const watchAbort = new AbortController()
    let aliceRun = ''
    await new Promise<void>(resolve => {
      void exchange(handle, watchAbort.signal, async client => {
        client.send({ kind: 'watch', session: 'sess-orion-acl', origin: 'https://kb.example', message: 'm-acl', reader: alice.readerToken })
        const ack = await client.read() as { kind: string; run?: string }
        expect(ack.kind).toBe('watching')
        aliceRun = ack.run!
        resolve()
        await new Promise<void>(r => watchAbort.signal.addEventListener('abort', () => r(), { once: true }))
      }).catch(() => {})
    })
    try {
      const aclReport = await exchange(handle, AbortSignal.timeout(5000), async client => {
        client.send({ kind: 'research', session: 'sess-orion-acl', run: aliceRun, question: 'When does Orion launch?', baseIds: [eng.id] })
        const ack = await client.read() as { kind: string }
        expect(ack.kind).toBe('approve')
        client.send({ kind: 'confirm' })
        for (;;) {
          const pkt = await client.read() as { kind: string; value?: any; step?: any }
          if (pkt.kind === 'progress') {
            expect(typeof pkt.step?.request).toBe('string')
            expect(typeof pkt.step?.response).toBe('string')
            expect(Array.isArray(pkt.step?.passages)).toBe(true)
          }
          if (pkt.kind === 'result') return pkt.value
        }
      })
      expect(aclReport.status).toBe('complete')
      expect(aclReport.usageRecorded).toBe(true)
      expect(aclReport.steps.every((s: unknown) => typeof s === 'string')).toBe(true)
      expect(aclReport.findings).toHaveLength(1)
      expect(aclReport.findings[0]).toMatchObject({
        baseId: eng.id,
        documentId: allowedDoc.id,
        quote: 'Project Orion launches on November 12.',
      })
      expect(typeof aclReport.findings[0].chunkId).toBe('string')
      expect(typeof aclReport.findings[0].citation).toBe('string')
      expect(Array.isArray(aclReport.timeline)).toBe(true)
      expect(aclReport.timeline.length).toBeGreaterThanOrEqual(3)
      // Verify ResearchJournal persisted the run for alice:
      const runs = service.researchJournal?.researchRuns('alice')
      expect(runs?.items.length).toBeGreaterThanOrEqual(1)
      // Verify renderResearch formats without error:
      const rendered = renderResearch(aclReport)
      expect(rendered).toContain('Library research — complete')
      expect(rendered).toContain('One research credit recorded.')
    } finally {
      watchAbort.abort()
    }

    // Now execute the registered thin-bridge `knowledge_research` tool end-to-end:
    stepNum = 0
    enforceNoSecret = false
    const researchTool = tools.find(t => t.name === 'knowledge_research')!
    const bridgeOut = await researchTool.execute(
      { question: 'When does Orion launch?', baseId: eng.id },
      { agent: { id: 'a-orion' }, callId: 'call-orion', signal: new AbortController().signal },
    )
    expect(bridgeOut.status).toBe('complete')
    expect(bridgeOut.usageRecorded).toBe(true)
    expect(bridgeOut.findings[0]?.documentId).toBe(allowedDoc.id)
    expect(bridgeOut.timeline.every((s: any) => typeof s.request === 'string' && typeof s.response === 'string' && Array.isArray(s.passages))).toBe(true)
    // Verify presentationMeta & render callbacks on the registered thin-bridge tool:
    const meta = researchTool.output?.presentationMeta?.({ question: 'When does Orion launch?' }, bridgeOut) as { status?: string; timeline?: unknown[] }
    expect(meta?.status).toBe('complete')
    expect(Array.isArray(meta?.timeline)).toBe(true)
    const renderedBlocks = researchTool.output?.render?.({ question: 'When does Orion launch?' }, bridgeOut) as Array<{ text?: string }>
    expect(renderedBlocks?.[0]?.text).toContain('Library research — complete')

    // Verify runResearch read_source + recheck enforce filterDocumentIds when reader access is revoked mid-run:
    const chunkSpy = vi.spyOn(service, 'chunkAtIndex')
    const aliceRec = service.auth.chatReaders.get(alice.readerToken)!
    let allowAllowedDoc = true
    const origFilter = service.filterDocumentIds.bind(service)
    const filterSpy = vi.spyOn(service, 'filterDocumentIds').mockImplementation(async (u, ids, sig, fresh) => {
      const set = await origFilter(u, ids, sig, fresh)
      if (!allowAllowedDoc) set.delete(allowedDoc.id)
      return set
    })
    try {
      let revokeTurn = 0
      await expect(runResearch(
        service,
        { question: 'Read Orion', baseIds: [eng.id], maxSteps: 4, reader: aliceRec.user, signal: new AbortController().signal },
        async () => {
          if (revokeTurn++ === 0) return { name: 'search_library', args: { query: 'Project Orion', plan: ['Read Orion'] } }
          allowAllowedDoc = false
          return { name: 'read_source', args: { source: 'S1', offset: 0 } }
        },
      )).rejects.toThrow(/access changed/i)
      expect(chunkSpy).not.toHaveBeenCalled()
    } finally {
      filterSpy.mockRestore()
      chunkSpy.mockRestore()
    }
  })

  it('enforces settings permission and full-document ACLs on export, restore, PATCH, and DELETE (#5)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-acl-exp-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const usersFile = join(root, 'users.json')
    const policyFile = join(root, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        syncer: { password: 'syncer-password', groups: ['KB-Readers', 'KB-Syncers'], paths: ['**'] },
        partialAdmin: { password: 'partial-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['Engineering', 'Engineering/allowed.md'] },
        fullAdmin: { password: 'full-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins'],
      sync: ['KB-Admins', 'KB-Syncers'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))

    const ctx = new Context()
    ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, {
      ...Config({} as Config),
      embeddingProvider: 'none',
      embeddingModel: '',
      chunkStorePath: join(root, 'chunks.sqlite'),
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })
    const service = ctx.get('knowledge') as KnowledgeService
    await service.whenReady()
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('Expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}/knowledge`
    cleanups.push(async () => {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
      await fiber.dispose()
    })

    const call = async (method: string, path: string, cookie?: string, body?: unknown) => {
      const res = await fetch(baseUrl + path, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, headers: res.headers, text: await res.text() }
    }
    const login = async (username: string, password: string) => {
      const res = await call('POST', '/auth/login', undefined, { username, password })
      expect(res.status).toBe(200)
      return res.headers.getSetCookie().find(h => h.startsWith('dsh_kb_session='))?.split(';')[0] ?? ''
    }

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const hr = await service.createBase({
      name: 'HR',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: 'open' } },
    })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const delegated = {
      id: 'delegated-od-1',
      name: 'FullAdmin OneDrive',
      description: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      config: {
        ownerId: 'fullAdmin',
        sharepoint: { target: 'Private OneDrive folder', oneDrive: true, driveId: 'onedrive:test-1', delegated: 'fp-1' },
      },
    }
    await store.putBase(delegated)
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'public info' })
    const secretDoc = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'top secret' })
    const h = createHash('sha256').update('z').digest('hex')
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: h })
    await store.putDocument({ ...store.getDocument(secretDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/secret.md', sourceHash: h })

    const syncerCookie = await login('syncer', 'syncer-password')
    const partialCookie = await login('partialAdmin', 'partial-password')
    const fullCookie = await login('fullAdmin', 'full-password')

    // 1. Sync-only user gets 403 on all /export* routes (requires 'settings').
    expect((await call('POST', `/bases/${eng.id}/export/estimate`, syncerCookie, {})).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/export`, syncerCookie, { directory: root })).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/export/cancel`, syncerCookie, { exportId: 'x'.repeat(20) })).status).toBe(403)

    // 2. Partial-access admin cannot export, estimate, restore, or flip shared=true on a base with denied docs.
    expect((await call('POST', `/bases/${eng.id}/export/estimate`, partialCookie, {})).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/export`, partialCookie, { directory: root })).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/restore`, partialCookie, { name: 'Clone' })).status).toBe(403)
    expect((await call('PATCH', `/bases/${eng.id}`, partialCookie, { config: { shared: true } })).status).toBe(403)

    // 3. Partial-access admin cannot restore, PATCH, or DELETE denied HR base (404).
    expect((await call('POST', `/bases/${hr.id}/restore`, partialCookie, { name: 'HR Clone' })).status).toBe(404)
    expect((await call('PATCH', `/bases/${hr.id}`, partialCookie, { name: 'Renamed HR' })).status).toBe(404)
    expect((await call('DELETE', `/bases/${hr.id}`, partialCookie)).status).toBe(404)

    // 4. Delegated OneDrive base refuses export/restore even for owner, and refuses PATCH/DELETE by other admin.
    expect((await call('PATCH', `/bases/${delegated.id}`, partialCookie, { name: 'Hijacked' })).status).toBe(404)
    expect((await call('DELETE', `/bases/${delegated.id}`, partialCookie)).status).toBe(404)
    await expect(service.estimateBaseExport(delegated.id, undefined, service.auth.authenticate({ headers: { cookie: fullCookie } }))).rejects.toThrow(/Delegated OneDrive/)
    await expect(service.restoreBase(delegated.id, 'Copy', undefined, service.auth.authenticate({ headers: { cookie: fullCookie } }))).rejects.toThrow(/Delegated OneDrive/)

    // 5. PATCH forbids mutating ownerId.
    expect((await call('PATCH', `/bases/${eng.id}`, fullCookie, { config: { ownerId: 'attacker' } })).status).toBe(403)
  })

  it('requires models permission on /local-ollama/*, /ocr/*, /local-ocr, /local-models, /model-suggestions, and hardens ollamaBase (#6)', async () => {
    const { call, login } = await startAdFixture()
    const alice = await login('alice', 'alice-password')

    // Read-only user is rejected (403) on all model-management & Ollama SSRF surfaces:
    expect((await call('GET', '/local-ollama/tags?baseUrl=http://169.254.169.254', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/local-ollama/status?model=x', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/local-ollama/pulls', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/ocr/install-status', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/local-ocr', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/local-models', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('GET', '/model-suggestions', { cookie: alice.cookie })).status).toBe(403)
    expect((await call('POST', '/probe-embedding-dimensions', { cookie: alice.cookie, body: {} })).status).toBe(403)
    // Read-only user CAN still read /local-model-status:
    expect((await call('GET', '/local-model-status', { cookie: alice.cookie })).status).toBe(200)

    // ollamaBase hardening:
    expect(ollamaBase('')).toBe('http://127.0.0.1:11434')
    expect(ollamaBase('http://127.0.0.1:11434///')).toBe('http://127.0.0.1:11434')
    expect(ollamaBase('https://ollama.internal/v1/')).toBe('https://ollama.internal/v1')
    expect(() => ollamaBase('file:///etc/passwd')).toThrow(InvalidRequestError)
    expect(() => ollamaBase('ftp://127.0.0.1:11434')).toThrow(InvalidRequestError)
    expect(() => ollamaBase('http://user:pass@127.0.0.1:11434')).toThrow(InvalidRequestError)
    expect(() => ollamaBase('http://127.0.0.1:11434?x=1')).toThrow(InvalidRequestError)
    expect(() => ollamaBase('http://127.0.0.1:11434#frag')).toThrow(InvalidRequestError)
    expect(() => ollamaBase('not a url')).toThrow(InvalidRequestError)
  })
})
