import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { duplexPair } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { splitsNumber } from '../shared/quantity-boundaries.mjs'
import { findCriticalNumericConflict } from '../src/knowledge/ocr-fallback.js'
import { tokenFromCookie } from '../src/knowledge/auth/session.js'
import { promptReaderCookie } from '../src/knowledge/auth/chat-reader.js'
import { GraphClient } from '../src/knowledge/sharepoint.js'
import { isValidMimeType, mimeTypeForFileName } from '../src/knowledge/parse.js'
import { validateUploadBatch } from '../src/knowledge/upload.js'
import { ArtifactRepository } from '../src/knowledge/artifacts.js'
import { processDocumentFile } from '../src/knowledge/document-processing.js'
import { MineruDeployment } from '../src/knowledge/mineru-deployment.js'
import { KnowledgeService, Config } from '../src/knowledge/index.js'
import { OneDriveConnector } from '../src/knowledge/onedrive.js'
import { indexHandler, channel } from '../src/tool-knowledge/index.js'
import { AuthError } from '../src/knowledge/auth/service.js'

const dirs: string[] = []
async function tempDir(prefix = 'dsh-adv-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('adversarial regressions (round 3)', () => {
  it('A1: quantity-boundaries executes in linear time without ReDoS on repeated compound units', () => {
    // Warm up V8 JIT once before timing.
    splitsNumber('1 bps/bps; - 2', 10)
    splitsNumber('1 (bps/bps;', 1)
    splitsNumber('1 (bps/bps x', 10)
    splitsNumber('1 b/b; - ', 6)
    splitsNumber('1 千米/千米; - 2', 8)

    const cases: Array<[string, number]> = [
      ['1 ' + 'bps/'.repeat(24) + 'bps; - 2', 90],
      ['1 ' + 'b/'.repeat(24) + 'b; - 2', 52],
      ['1 (' + 'bps/'.repeat(24) + 'bps;', 1],
      ['1 (' + 'bps/'.repeat(24) + 'bps x', 104],
      ['1 ' + 'b/'.repeat(24) + 'b; - ', 52],
      ['1 ' + '千米/'.repeat(24) + '千米; - 2', 74],
      ['1 ' + '小时/'.repeat(24) + '小时; - 2', 74],
      ['1 (' + 'mn h/'.repeat(36) + 'mn h x', 95],
      ['1 (' + 'mn l/'.repeat(36) + 'mn l x', 95],
      ['1 (' + 'mn Pa/'.repeat(36) + 'mn Pa x', 105],
      ['1 (' + 'mn eV/'.repeat(36) + 'mn eV x', 105],
      ['1 (' + 'mn Ah/'.repeat(36) + 'mn Ah x', 105],
      ['1 (' + 'mn pound/'.repeat(24) + 'mn pound x', 100],
    ]
    for (const [sample, at] of cases) {
      const idx = Math.min(at, sample.length - 1)
      // Trigger one-time V8 JIT regex tier-up on Latin1/UC16 before measuring scaling.
      splitsNumber(sample, idx)
      const start = performance.now()
      splitsNumber(sample, idx)
      expect(performance.now() - start).toBeLessThan(25)
    }
    // Preserve legitimate compound-unit and Chinese quantity boundary behavior.
    expect(splitsNumber('5 mg/kg/day ± 1 mg/kg/day', 5)).toBe(true)
    expect(splitsNumber('100 bps', 3)).toBe(true)
    expect(splitsNumber('25 °C', 2)).toBe(true)
    expect(splitsNumber('产能达 500万 千瓦。', 8)).toBe(true)
    expect(splitsNumber('总长 500万 千米。', 7)).toBe(true)
    expect(splitsNumber('重量 500万 千克。', 7)).toBe(true)
    expect(splitsNumber('5 千瓦时', 4)).toBe(true)
    expect(splitsNumber('5千瓦时', 3)).toBe(true)
    expect(splitsNumber('5 万千瓦时', 5)).toBe(true)
    expect(splitsNumber('5 万 千瓦时', 6)).toBe(true)
    expect(splitsNumber('500万 千瓦时', 7)).toBe(true)
  })

  it('A2: findCriticalNumericConflict catches leading-decimal sign/magnitude/comparator and compound-rate changes', () => {
    expect(findCriticalNumericConflict(
      'Tolerance -.5 mm on shaft',
      'Tolerance +.5 mm on shaft with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Tolerance .5 mm on shaft',
      'Tolerance 5 mm on shaft with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Margin >= .5%',
      'Margin <= .5% with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Rate 5 m/s measured',
      'Rate 5 m/h measured with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Molar mass 18 g/mol',
      'Molar mass 18 g/mo with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Rate 5 m/wk',
      'Rate 5 m/wks with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Fee $50 per day',
      'Fee $50 per month with extra paragraph text detected here',
    )).toBeDefined()
    expect(findCriticalNumericConflict(
      'Fee $50 / day',
      'Fee $50 / year with extra paragraph text detected here',
    )).toBeDefined()
    // Preserved values across prose expansion still pass.
    expect(findCriticalNumericConflict(
      'End. Tolerance -.5 mm at 5 m/s',
      'End. Tolerance -.5 mm at 5 m/s with additional clean prose around the table',
    )).toBeUndefined()
  })

  it('B1: security cookie parsers fail closed on duplicate cookie names', () => {
    const readerA = 'a'.repeat(43)
    const readerB = 'b'.repeat(43)
    expect(tokenFromCookie('dsh_kb_session=tok1')).toBe('tok1')
    expect(tokenFromCookie('dsh_kb_session=tok1; dsh_kb_session=tok2')).toBeUndefined()
    expect(promptReaderCookie(`dsh_kb_chat_reader=${readerA}`)).toBe(readerA)
    expect(promptReaderCookie(`dsh_kb_chat_reader=${readerA}; dsh_kb_chat_reader=${readerB}`)).toBeUndefined()
  })

  it('B6: GraphClient fails closed on custom baseUrl without tokenUrl and validates download redirects', async () => {
    const fetchMock = vi.fn(async () => new Response('ok'))
    const customNoToken = new GraphClient({
      tenantId: 't',
      clientId: 'c',
      clientSecret: 's',
      baseUrl: 'https://custom-graph.internal/v1.0',
    }, fetchMock as unknown as typeof fetch)
    await expect(customNoToken.token()).rejects.toThrow(/sharepointTokenUrl/i)
    expect(fetchMock).not.toHaveBeenCalled()

    // Hostile redirect target must be rejected; bearer token must never be forwarded.
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const hostileFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.includes('/oauth2/v2.0/token')) {
        return new Response(JSON.stringify({ access_token: 'secret-tok', expires_in: 3600 }), { status: 200 })
      }
      if (url.endsWith('/content')) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })
      }
      return new Response('should-not-fetch', { status: 200 })
    })
    const publicClient = new GraphClient({
      tenantId: 't',
      clientId: 'c',
      clientSecret: 's',
    }, hostileFetch as unknown as typeof fetch)
    await expect(publicClient.downloadItem('d1', 'i1')).rejects.toThrow(/unexpected download host/i)
    expect(calls.some(c => c.url.includes('evil.example'))).toBe(false)

    // Valid SharePoint storage redirect drops Authorization and uses redirect: 'error'.
    const validCalls: Array<{ url: string; init?: RequestInit }> = []
    const validFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      validCalls.push({ url, init })
      if (url.includes('/oauth2/v2.0/token')) {
        return new Response(JSON.stringify({ access_token: 'secret-tok', expires_in: 3600 }), { status: 200 })
      }
      if (url.endsWith('/content')) {
        return new Response(null, { status: 302, headers: { location: 'https://tenant.sharepoint.com/download?sig=1' } })
      }
      return new Response('downloaded-bytes', { status: 200 })
    })
    const okClient = new GraphClient({
      tenantId: 't',
      clientId: 'c',
      clientSecret: 's',
    }, validFetch as unknown as typeof fetch)
    const data = await okClient.downloadItem('d1', 'i1')
    expect(new TextDecoder().decode(data)).toBe('downloaded-bytes')
    const hop = validCalls.find(c => c.url.includes('tenant.sharepoint.com'))
    expect(hop).toBeDefined()
    expect(hop?.init?.redirect).toBe('error')
    expect(new Headers(hop?.init?.headers).has('authorization')).toBe(false)
  })

  it('B7: mimeType validation rejects header-injection characters and falls back safely', () => {
    expect(isValidMimeType('text/plain; charset=utf-8')).toBe(true)
    expect(isValidMimeType('text/plain\r\nX-Injected: 1')).toBe(false)
    expect(isValidMimeType('text/plain\r\n;foo=bar')).toBe(false)
    expect(isValidMimeType('text/plain;\r\ncharset=utf-8')).toBe(false)
    expect(isValidMimeType('text/plain;\u00a0charset=utf-8')).toBe(false)
    expect(isValidMimeType('application/pdf\0')).toBe(false)
    expect(mimeTypeForFileName('report.pdf', 'application/pdf\r\nEvil: 1')).toBe('application/pdf')
    expect(mimeTypeForFileName('data.unknown', 'bad\nvalue')).toBeUndefined()
    expect(() => validateUploadBatch({
      files: [{ fileName: 'a.txt', mimeType: 'text/plain\r\nX-Bad: 1', contentBase64: Buffer.from('hi').toString('base64') }],
    })).toThrow(/valid media type/i)
    // Empty mimeType sent by browsers for unknown file types remains accepted.
    expect(() => validateUploadBatch({
      files: [{ fileName: 'a.md', mimeType: '', contentBase64: Buffer.from('hi').toString('base64') }],
    })).not.toThrow()
  })

  it('C2: transient progress checkpoint failure does not poison progressWrite or discard extraction', async () => {
    const dir = await tempDir('dsh-docproc-')
    const artifacts = new ArtifactRepository(dir)
    let calls = 0
    const origSaveJob = artifacts.saveJob.bind(artifacts)
    vi.spyOn(artifacts, 'saveJob').mockImplementation(async (job, replacementHash) => {
      calls += 1
      // Fail the 2nd saveJob (the first progress({ stage: 'parsing' }) write) transiently.
      if (calls === 2) throw new Error('transient disk hiccup')
      return origSaveJob(job, replacementHash)
    })
    const result = await processDocumentFile({
      baseId: 'b1',
      documentId: 'd1',
      fileName: 'note.txt',
      bytes: Buffer.from('hello durable world'),
      config: { documentProcessorProvider: 'builtin', imageCaptionProvider: 'off' } as never,
      artifacts,
    })
    expect(result.text).toContain('hello durable world')
    const saved = await artifacts.getJob('b1', 'd1')
    expect(saved?.state).toBe('completed')
  })

  it('C6: ArtifactRepository.getJob ignores rejections from unrelated in-flight saveJob writes', async () => {
    const dir = await tempDir('dsh-art-')
    const artifacts = new ArtifactRepository(dir)
    await artifacts.saveJob({
      version: 1, baseId: 'b1', documentId: 'd1', sourceHash: 'a'.repeat(64),
      fingerprint: 'fp', submissionFingerprint: 'sfp', state: 'running',
      progress: { stage: 'parsing', jobId: 'job-1' }, updatedAt: Date.now(),
    })
    // Trigger a failing saveJob while getJob runs concurrently.
    const failing = (artifacts as unknown as { queueWrite(b: string, k: string, fn: () => Promise<void>): Promise<void> })
      .queueWrite('b1', 'b1/d1', async () => { throw new Error('transient write fail') })
    const job = await artifacts.getJob('b1', 'd1')
    await failing.catch(() => {})
    expect(job?.progress.jobId).toBe('job-1')
  })

  it('C3 & C5: MineruDeployment serializes concurrent stop(), preserves ready phase on persist failure, and avoids false reconciliation_required on cancel', async () => {
    const dir = await tempDir('dsh-mineru-')
    const root = join(dir, 'install')
    const pointer = join(dir, 'pointer.json')
    let stopCalls = 0
    let releaseStop!: () => void
    const stopGate = new Promise<void>(resolve => { releaseStop = resolve })
    const child = new EventEmitter()
    let gateStop = false
    const service = {
      url: 'http://127.0.0.1:18879',
      apiKey: 'k',
      child: child as never,
      stop: vi.fn(async () => {
        if (gateStop) {
          stopCalls += 1
          await stopGate
        }
      }),
    }
    const plan = {
      id: 'p1', root, modelRoot: join(root, 'models'), expiresAt: Date.now() + 60_000,
      blockers: [], files: [], python: { executable: 'python', source: 'fixture', eligible: true, fingerprint: 'fp' },
      modelEndpoint: 'https://huggingface.co', pythonIndexUrl: 'https://pypi.org/simple',
    }
    const deps = {
      plan: async () => plan as never,
      inspectPython: async () => plan.python as never,
      prepare: async () => join(root, 'envs', 'e1'),
      download: async () => {},
      start: vi.fn(async () => service as never),
      probe: async () => {},
      validate: async (_r: string, _sig: AbortSignal) => {},
    }
    const manager = new MineruDeployment(() => pointer, deps)
    const p = await manager.preflight({ root })
    await manager.prepare(p.id)
    while ((await manager.status()).active) await new Promise(r => setTimeout(r, 5))
    expect((await manager.status()).phase).toBe('ready')

    // Start and run two concurrent stop() calls — must not throw ENOENT or stop twice.
    gateStop = true
    await manager.start()
    while ((await manager.status()).active) await new Promise(r => setTimeout(r, 5))
    expect((await manager.status()).service).toBe('running')
    const s1 = manager.stop()
    const s2 = manager.stop()
    releaseStop()
    const [r1, r2] = await Promise.all([s1, s2])
    expect(r1.service).toBe('stopped')
    expect(r2.service).toBe('stopped')
    expect(stopCalls).toBe(1)

    // Cancel during startChecked() -> clean stopped state on disk -> no false reconciliation_required on restore.
    deps.validate = vi.fn(async (_r: string, sig: AbortSignal) => {
      if (sig.aborted) throw new Error('aborted')
      await new Promise((_res, rej) => sig.addEventListener('abort', () => rej(new Error('aborted')), { once: true }))
    })
    await manager.start()
    await manager.stop()
    expect((await manager.status()).service).toBe('stopped')
    await expect(stat(join(root, '.operation.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
    const restored = new MineruDeployment(() => pointer, deps)
    const restoredStatus = await restored.status()
    expect(restoredStatus.phase).toBe('ready')
    expect(restoredStatus.error).toBeUndefined()
  })

  it('B2 & B4: canonical auth paths reject trailing/encoded variants and trusted proxy isolates login peer rate limit', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_ALLOW_MEMORY', '1')
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.example')
    vi.stubEnv('DSH_KNOWLEDGE_TRUSTED_PROXIES', '127.0.0.1,2001:db8:0:0:0:0:0:1')
    const dir = await tempDir('dsh-ad-rate-')
    const { writeFile } = await import('node:fs/promises')
    const adMockFile = join(dir, 'ad.json')
    const adGroupPolicyFile = join(dir, 'policy.json')
    await writeFile(adMockFile, JSON.stringify({
      users: {
        alice: {
          password: 'StrongPass!123',
          displayName: 'Alice',
          groups: ['Readers'],
        },
      },
    }))
    await writeFile(adGroupPolicyFile, JSON.stringify({
      read: ['Readers'],
    }))
    const ctx = new Context()
    let handler!: (req: IncomingMessage, res: ServerResponse) => void
    ctx.provide('webServer', {
      host: '127.0.0.1',
      getOrigin: () => 'https://kb.example',
      register(route: { handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        handler = route.handler
        return () => {}
      },
    } as never)
    await ctx.plugin(KnowledgeService, Config({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile,
      adGroupPolicyFile,
      embeddingProvider: 'none',
      autoInstallOcr: false,
    } as never))
    const service = ctx.get('knowledge')!
    await service.whenReady()
    const server = createServer((req, res) => handler(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    try {
      const post = (path: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-dsh-knowledge-management': '1',
            origin: `http://127.0.0.1:${port}`,
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        })
      const postRaw = (rawPath: string, body: unknown) =>
        new Promise<number>((resolve, reject) => {
          const payload = JSON.stringify(body)
          const req = httpRequest({
            hostname: '127.0.0.1',
            port,
            path: rawPath,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              'x-dsh-knowledge-management': '1',
              origin: `http://127.0.0.1:${port}`,
            },
          }, res => {
            res.resume()
            res.on('end', () => resolve(res.statusCode ?? 0))
          })
          req.on('error', reject)
          req.end(payload)
        })
      // B2: trailing slash, percent-encoded, dot-segment, and fragment auth paths must 404.
      expect(await postRaw('/knowledge/auth/login/', { username: 'alice', password: 'StrongPass!123' })).toBe(404)
      expect(await postRaw('/knowledge/%61uth/login', { username: 'alice', password: 'StrongPass!123' })).toBe(404)
      expect(await postRaw('/knowledge/x/../auth/login', { username: 'alice', password: 'StrongPass!123' })).toBe(404)
      expect(await postRaw('/knowledge/auth/login#x', { username: 'alice', password: 'StrongPass!123' })).toBe(404)

      // Two trusted hops. Client-supplied prefixes must not change the bucket.
      for (let i = 0; i < 30; i += 1) {
        const res = await post('/knowledge/auth/login', { username: `u${i}`, password: 'wrong' }, { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.10, 2001:db8::1` })
        expect([401, 429]).toContain(res.status)
      }
      // IP A is now rate limited (429).
      expect((await post('/knowledge/auth/login', { username: 'alice', password: 'StrongPass!123' }, { 'x-forwarded-for': '203.0.113.10' })).status).toBe(429)
      // Legitimate user from IP B MUST still succeed (200), not be locked out by IP A.
      expect((await post('/knowledge/auth/login', { username: 'alice', password: 'StrongPass!123' }, { 'x-forwarded-for': '198.51.100.20, 2001:db8::1' })).status).toBe(200)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await ctx.fiber.dispose()
    }
  })

  it('B5: index-host supersedes prior watch for the same session without Turn already running error', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_ALLOW_MEMORY', '1')
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.example')
    const ctx = new Context()
    ctx.provide('webServer', { host: '127.0.0.1', getOrigin: () => 'https://kb.example', register: () => () => {} } as never)
    await ctx.plugin(KnowledgeService, Config({ authMode: 'none', embeddingProvider: 'none', autoInstallOcr: false } as never))
    const service = ctx.get('knowledge')!
    await service.whenReady()
    try {
      const handle = indexHandler(ctx)
      const [c1, s1] = duplexPair()
      const [c2, s2] = duplexPair()
      const p1 = handle(channel(s1))
      const client1 = channel(c1)
      client1.send({ kind: 'watch', session: 'sess-1', message: 'm1', origin: service.citationOrigin() })
      const ack1 = await client1.read()
      expect(ack1.kind).toBe('watching')

      // Open second watch for the SAME session while first socket is still open (simulates half-open / race).
      const p2 = handle(channel(s2))
      const client2 = channel(c2)
      client2.send({ kind: 'watch', session: 'sess-1', message: 'm2', origin: service.citationOrigin() })
      const ack2 = await client2.read()
      expect(ack2.kind).toBe('watching')
      expect(ack2.run).not.toBe(ack1.run)

      // Closing first socket must NOT clear the active second watcher.
      // Match exchange(): Node 22 does not destroy the peer of a duplexPair.
      c1.destroy()
      s1.destroy()
      await p1.catch(() => {})
      client2.send({ kind: 'ping' })
      expect((await client2.read()).kind).toBe('pong')

      c2.destroy()
      s2.destroy()
      await p2.catch(() => {})
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('B3: OneDriveConnector.sync propagates storage_quota_exceeded instead of swallowing into failed count', async () => {
    const quotaError = new AuthError(413, 'storage_quota_exceeded', 'limit exceeded')
    const connector = new OneDriveConnector({
      bind: async () => ({ baseId: 'b1', sourceId: 's1' }),
      open: async () => ({
        rows: [],
        healthy: async () => false,
        checkQuota: (bytes: number) => { if (bytes > 100) throw quotaError },
        ingest: async () => { throw quotaError },
        remove: async () => {},
        restrict: async () => {},
      }),
    }, new AbortController().signal)
    const user = { id: 'u1', name: 'Reader', kind: 'local' as const, permissions: ['read' as const], groups: [] }
    // Inject a bound connection directly to verify sync propagates 413 instead of counting failed++.
    ;(connector as unknown as { active: unknown }).active = {
      user,
      controller: new AbortController(),
      drive: { id: 'drive-1', kind: 'personal' },
      binding: { baseId: 'b1', sourceId: 's1', folder: { driveId: 'drive-1', folderId: 'f1', name: 'Docs', path: '/Docs' } },
      graph: {
        drive: async () => ({ id: 'drive-1', kind: 'personal' }),
        scan: async () => ({ files: [{ id: 'file-1', name: 'big.txt', path: 'big.txt', size: 500, eTag: 'e1' }], skipped: 0 }),
        download: async () => new Uint8Array(500),
        verify: async () => {},
      },
    }
    await expect(connector.sync(user, new AbortController().signal)).rejects.toMatchObject({ code: 'storage_quota_exceeded', status: 413 })
  })
})
