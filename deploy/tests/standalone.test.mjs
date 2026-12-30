import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { certificate } from './certificate.mjs'
import { readFile, writeFile } from 'node:fs/promises'
import { testHome } from './test-home.mjs'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { createServer, request as httpRequest } from 'node:http'
import { randomBytes } from 'node:crypto'
import { configure, select, profile } from '../infrastructure.mjs'
import { start, firstRunNotice, warmRetrieval } from '../server.mjs'
import { listen } from '../net.mjs'
import { workspaceMap } from '../web.mjs'
import { IndexClient } from '../../lib/bridge.js'

async function fixture(defer, handler) {
  const server = createServer(handler)
  defer(await listen(server, '127.0.0.1', 0))
  return 'http://127.0.0.1:' + server.address().port
}

test('Standalone server persists data through a restart, serves AGPL source footer, and rejects a second writer', async (t) => {
  const { home } = await testHome(t, 'kb-test-')
  const config = { home, port: 0, knowledge: { authMode: 'none' } }
  const first = await start(config)
  try {
    const html = await (await fetch(first.origin)).text()
    assert.match(html, /portal\.js/)
    assert.match(html, /Corresponding Source/)
    assert.match(html, /https:\/\/github\.com\/Soren-ABT\/dsh-knowledge/)
    assert.equal((await fetch(first.origin + '/knowledge/portal.js')).status, 200)
    assert.equal((await fetch(first.origin + '/healthz')).status, 200)
    const created = await first.service.createBase({ name: 'independent KB' })
    await first.service.addTextDocument({
      baseId: created.id,
      title: 'notice',
      content: 'Aster approved',
    })
    await assert.rejects(start(config), /locked/)
  } finally {
    await first.close()
  }
  const second = await start(config)
  try {
    const bases = await (await fetch(second.origin + '/knowledge/bases')).json()
    assert.equal(bases.value.find((x) => x.name === 'independent KB').documentCount, 1)
  } finally {
    await second.close()
  }
})

test('Reject anonymous shared services, invalid sourceUrl, and duplicate workspace destinations', async () => {
  await assert.rejects(
    start({ home: 'unused', host: '0.0.0.0', knowledge: { authMode: 'none' } }),
    /HTTPS/,
  )
  await assert.rejects(
    start({ home: 'unused', sourceUrl: 'javascript:alert(1)', knowledge: { authMode: 'none' } }),
    /http/,
  )
  assert.throws(() => workspaceMap({ a: 'http://127.0.0.1:5', b: 'http://127.0.0.1:5' }), /isolated/)
})

test('Real mTLS bridge retrieval, indexer planner research, and infrastructure profile switching with SIGKILL lock recovery', async (t) => {
  const { home, defer } = await testHome(t, 'kb-mtls-')
  const tls = certificate(home)
  const tokenFile = join(home, 'router-secret')
  const secret = randomBytes(32).toString('hex')
  await writeFile(tokenFile, secret)

  let steps = 0
  const router = await fixture(defer, async (req, res) => {
    if (req.url === '/healthz') return res.end(JSON.stringify({ status: 'ok', readyWorkers: 1 }))
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(req.headers.authorization, 'Bearer ' + secret)
    assert.equal(req.headers['x-inference-priority'], 'background')
    assert.equal(body.model, 'local-model')
    const turn = JSON.parse(body.messages[1].content)
    const planned = turn.plan.length > 0
    steps++
    const fn = planned
      ? {
          name: 'finish_research',
          arguments: JSON.stringify({
            findings: [
              {
                source: turn.evidence.find((x) => x.text.includes('Aster approved'))?.source,
                quote: 'Aster approved',
                claim: 'Approved',
              },
            ],
            gaps: [],
          }),
        }
      : {
          name: 'search_library',
          arguments: JSON.stringify({ query: 'Aster', plan: ['Aster decision'] }),
        }
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: fn }] } }],
      }),
    )
  })

  const publicOrigin = 'https://research.example.org'
  const instance = await start({
    home,
    port: 0,
    publicOrigin,
    bridge: { ...tls, port: 0 },
    knowledge: { authMode: 'local' },
    planner: { model: 'local-model', tokenFile, origin: router },
  })
  defer(instance.close)
  // Allow bridge retrieval in standalone test mode without an external auth provider.
  delete process.env.DSH_KNOWLEDGE_REQUIRE_READER

  const created = await instance.service.createBase({ name: 'Research' })
  await instance.service.addTextDocument({
    baseId: created.id,
    title: 'notice',
    content: 'Aster approved on May 10',
  })
  await instance.service.waitForIdle()

  const file = join(home, 'deployment.json')
  const target = {
    knowledge: 'http://127.0.0.1:' + instance.port,
    router,
    bridge: 'tls://127.0.0.1:' + instance.bridgePort,
    client: tls,
    fallback: 'pinned',
  }
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      active: 'primary',
      targets: { primary: target, replica: target, invalid: { ...target, router: target.knowledge } },
    }),
  )

  // Simulate a crashed process holding the SQLite selection lock and dying via SIGKILL.
  const killed = spawnSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    process.kill(process.pid, 'SIGKILL')
  `, file + '.lock.sqlite'], { timeout: 5000 })
  assert.equal(killed.signal, 'SIGKILL')

  await assert.rejects(select(file, 'invalid'), /No compatible/)
  assert.equal((await profile(file)).name, 'primary')
  await select(file, 'replica')
  assert.equal((await profile(file)).name, 'replica')
  await select(file, '--rollback')
  assert.equal((await profile(file)).name, 'primary')

  const chatConfig = await configure({ infrastructureFile: file, publicOrigin }, 'chat')
  assert.equal(chatConfig.DSH_KNOWLEDGE_SERVER_URL, target.bridge)
  const foreground = await configure(
    { infrastructureFile: file, models: { main: { fallbackModels: ['other'] } } },
    'foreground',
  )
  assert.deepEqual(foreground.models.main.fallbackModels, [])
  assert.equal(foreground.routerOrigin, router)

  process.env.DSH_KNOWLEDGE_TLS_CA = tls.caFile
  process.env.DSH_KNOWLEDGE_TLS_CERT = tls.certFile
  process.env.DSH_KNOWLEDGE_TLS_KEY = tls.keyFile
  const client = new IndexClient('tls://127.0.0.1:' + instance.bridgePort, publicOrigin)
  defer(() => client.dispose())

  const signal = AbortSignal.timeout(20_000)
  const session = 'session-reader'
  await client.watch(session, 'request-one', undefined, () => {})
  const bases = await client.request(session, signal, { kind: 'bases' })
  assert.equal(bases.bases.length, 1)
  const docs = await client.request(session, signal, { kind: 'documents', baseId: created.id })
  assert.equal(docs.documents.length, 1)
  const result = await client.request(session, signal, { kind: 'search', query: 'Aster', baseIds: [created.id] })
  assert.match(result, /Aster approved/)
  const readResult = await client.request(session, signal, { kind: 'read', documentId: docs.documents[0].id, index: 0 })
  assert.match(readResult, /Aster approved/)

  const report = await client.execute(
    { question: 'Aster decision?', baseId: created.id },
    session,
    signal,
    async () => true,
    async () => assert.fail('Chat must not plan the investigation'),
    () => {},
  )
  assert.equal(report.status, 'complete', JSON.stringify(report.gaps))
  assert.equal(report.usageRecorded, true)
  assert.equal(steps, 2)
})

test('first-run setup is visible only at the local operator terminal', async (t) => {
  const local = { authMode: 'local', bootstrapSetupToken: () => 'fixture-only' }
  let message = ''
  const write = (line) => {
    message += line
  }
  firstRunNotice(local, { write, isTTY: false })
  assert.doesNotMatch(message, /fixture-only/)
  message = ''
  firstRunNotice(local, { write, isTTY: true })
  assert.match(message, /fixture-only/)
  message = ''
  firstRunNotice({ ...local, bootstrapSetupToken: () => undefined }, { write, isTTY: true })
  assert.equal(message, '')

  // Real standalone server in authMode: 'local' exposes bootstrapSetupToken() and storageUnavailable:
  const { home } = await testHome(t, 'kb-local-bootstrap-')
  const instance = await start({ home, port: 0, knowledge: { authMode: 'local' } })
  try {
    assert.equal(instance.service.storageUnavailable, false)
    const token = instance.service.bootstrapSetupToken()
    assert.equal(typeof token, 'string')
    assert.ok(token.length >= 16)
    message = ''
    firstRunNotice(instance.service, { write, isTTY: false })
    assert.ok(!message.includes(token))
    message = ''
    firstRunNotice(instance.service, { write, isTTY: true })
    assert.ok(message.includes(token))
  } finally {
    await instance.close()
  }
})

test('startup warms only enabled local encoders through the unmetered path', async () => {
  const calls = []
  const service = {
    isEnabled: () => true,
    resolveInvocationScope: () => ({ enabled: [{ id: 'remote' }, { id: 'local' }] }),
    getConfigFor: id => ({ embeddingProvider: id === 'remote' ? 'openai' : 'local' }),
    async warmRetrieval(id, signal) {
      calls.push([id, signal.aborted])
      return { total: 15, retrieval: { vector: { succeeded: true } } }
    },
  }
  await warmRetrieval(service)
  await warmRetrieval({ ...service, isEnabled: () => false })
  assert.deepEqual(calls, [['local', false]])
})

test('standalone server enforces Host, forwarding-header, Origin and Sec-Fetch-Site trust fences across all routes', async (t) => {
  const send = (port, method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })

  // authMode: none (loopback only)
  const { home: noneHome } = await testHome(t, 'kb-trust-none-')
  const noneInstance = await start({ home: noneHome, port: 0, knowledge: { authMode: 'none' } })
  try {
    const port = noneInstance.port
    assert.equal(await send(port, 'GET', '/', { host: 'evil.rebind.example:8780' }), 403)
    assert.equal(await send(port, 'GET', '/knowledge/portal.js', { host: 'evil.rebind.example:8780' }), 403)
    assert.equal(await send(port, 'GET', '/knowledge/bases', { host: `127.0.0.1:${port}`, 'x-forwarded-for': '203.0.113.9' }), 403)
    assert.equal(await send(port, 'POST', '/knowledge/processing/pause', { host: `127.0.0.1:${port}`, origin: 'https://attacker.example' }), 403)
    assert.equal(await send(port, 'POST', '/knowledge/processing/pause', { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'same-site' }), 403)
    assert.equal(await send(port, 'GET', '/', { host: `127.0.0.1:${port}` }), 200)
    assert.equal(await send(port, 'GET', '/knowledge/portal.js', { host: `127.0.0.1:${port}` }), 200)
    assert.equal(await send(port, 'POST', '/knowledge/processing/pause', { host: `127.0.0.1:${port}` }), 200)
  } finally {
    await noneInstance.close()
  }

  // authMode: local (loopback Host check + CSRF check on POST)
  const { home: localHome } = await testHome(t, 'kb-trust-local-')
  const localInstance = await start({ home: localHome, port: 0, knowledge: { authMode: 'local' } })
  try {
    const port = localInstance.port
    assert.equal(await send(port, 'GET', '/', { host: 'evil.rebind.example:8780' }), 403)
    assert.equal(await send(port, 'POST', '/knowledge/auth/logout', { host: `127.0.0.1:${port}`, origin: 'https://attacker.example' }), 403)
    assert.equal(await send(port, 'POST', '/knowledge/auth/logout', { host: `127.0.0.1:${port}`, origin: 'null' }), 403)
    assert.equal(await send(port, 'POST', '/knowledge/auth/logout', { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' }), 403)
    assert.equal(await send(port, 'GET', '/', { host: `127.0.0.1:${port}` }), 200)
    assert.equal(await send(port, 'POST', '/knowledge/auth/logout', {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'sec-fetch-site': 'same-origin',
    }), 200)

    // HTTP/1.0 omitted Host header fails closed with 403 on real TCP socket:
    const rawStatus = await new Promise((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('GET /healthz HTTP/1.0\r\n\r\n')
      })
      let data = ''
      sock.on('data', (chunk) => { data += chunk.toString('utf8') })
      sock.on('end', () => resolve(Number(data.split(' ')[1])))
      sock.on('error', reject)
    })
    assert.equal(rawStatus, 403)
  } finally {
    await localInstance.close()
  }

  // Container/gateway wildcard host (0.0.0.0) + publicOrigin + healthName allows loopback peer, publicOrigin host, and healthName while rejecting foreign hosts:
  const { home: wildHome } = await testHome(t, 'kb-trust-wildcard-')
  const tls = certificate(wildHome)
  const wildInstance = await start({
    home: wildHome,
    host: '0.0.0.0',
    port: 0,
    tls,
    publicOrigin: 'https://research.example.org',
    healthName: 'kb.internal.example',
    knowledge: { authMode: 'local' },
  })
  try {
    const { request: httpsRequest } = await import('node:https')
    const ca = await readFile(tls.caFile)
    const sendTls = (reqHost) =>
      new Promise((resolve, reject) => {
        const req = httpsRequest(
          {
            hostname: '127.0.0.1',
            port: wildInstance.port,
            path: '/healthz',
            method: 'GET',
            ca,
            servername: 'localhost',
            headers: { host: reqHost },
          },
          (res) => {
            res.resume()
            res.on('end', () => resolve(res.statusCode))
          },
        )
        req.on('error', reject)
        req.end()
      })
    assert.equal(await sendTls(`127.0.0.1:${wildInstance.port}`), 200)
    assert.equal(await sendTls('research.example.org'), 200)
    assert.equal(await sendTls(`kb.internal.example:${wildInstance.port}`), 200)
    assert.equal(await sendTls('evil.example'), 403)
  } finally {
    await wildInstance.close()
  }
})
