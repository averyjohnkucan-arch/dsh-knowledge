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

    const slots: string[] = []
    const services: Record<string, unknown> = {
      slots: {
        inject(_name: string, cb: () => void) { cb() },
        register(opts: { id?: string; key?: string; name?: string }) {
          slots.push(opts.id ?? opts.key ?? opts.name ?? 'unknown')
          return () => {}
        },
      },
      locale: { register: () => () => {}, bind: () => (k: string) => k },
    }
    // Note: no `inject` method on `ctx` (matches benchmark-panel.mjs)!
    expect(() => exports.apply({ get: (k: string) => services[k], effect() {} })).not.toThrow()
    expect(slots).toContain('knowledge-chat-view')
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
    const firstLlmStarted = new Promise<void>(resolve => {
      ctx.provide('llm' as never, {
        async *stream() {
          resolve()
          await new Promise<void>(r => { releaseFirstLlm = r })
          yield { type: 'block-end', block: { type: 'tool-call', name: 'finish_research', arguments: JSON.stringify({ findings: [], gaps: [] }) } }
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
        return client.read()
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
