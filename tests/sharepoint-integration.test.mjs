import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { GraphClient, syncSharePoint, Ingestor, AccessController, DEFAULT_CONFIG, DisabledOcr } from '../lib/testing.js'
import { openStore } from './helpers.mjs'

const files = {
  item1: { name: 'policy.md', text: '# Policy\n\nTravel is reimbursed within 14 days.', perm: { roles: ['read'], grantedToV2: { user: { id: 'u-alice' } } } },
  item2: { name: 'handbook.md', text: '# Handbook\n\nEngineering owns the deploy pipeline.', perm: { roles: ['read'], grantedToV2: { group: { id: 'g-eng' } } } },
  item3: { name: 'secret.md', text: '# Secret\n\nBoard-only material.', perm: { roles: ['write'], grantedToV2: { user: { id: 'u-bob' } } } },
}

function startFakeGraph() {
  const seen = { deltaTokens: [] }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://local')
    const json = body => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/token') return json({ access_token: 'tok', expires_in: 3600 })
    if (url.pathname === '/v1.0/drives/d1/root/delta') {
      const token = url.searchParams.get('token')
      seen.deltaTokens.push(token)
      const origin = `http://${req.headers.host}`
      if (token === 'delta-1') {
        return json({ value: [], deltaLink: `${origin}/v1.0/drives/d1/root/delta?token=delta-2` })
      }
      if (url.searchParams.get('page') === '2') {
        return json({
          value: [{ id: 'item3', name: 'secret.md', file: {}, parentReference: { path: '/drives/d1/root:/Board' } }],
          deltaLink: `${origin}/v1.0/drives/d1/root/delta?token=delta-1`,
        })
      }
      return json({
        value: [
          { id: 'item1', name: 'policy.md', file: { mimeType: 'text/markdown' }, parentReference: { path: '/drives/d1/root:/Policies' } },
          { id: 'item2', name: 'handbook.md', file: { mimeType: 'text/markdown' }, parentReference: { path: '/drives/d1/root:/Engineering' } },
        ],
        nextLink: `${origin}/v1.0/drives/d1/root/delta?page=2`,
      })
    }
    if (url.pathname === '/v1.0/drives/d1/items/item3/content') {
      res.writeHead(200)
      return res.end(files.item3.text)
    }
    const content = /^\/v1\.0\/drives\/d1\/items\/(item\d)\/content$/.exec(url.pathname)
    if (content) {
      res.writeHead(200)
      return res.end(files[content[1]].text)
    }
    const permissions = /^\/v1\.0\/drives\/d1\/items\/(item\d)\/permissions$/.exec(url.pathname)
    if (permissions) return json({ value: [files[permissions[1]].perm] })
    res.writeHead(404)
    res.end('not found')
  })
  return { server, seen }
}

test('sharepoint sync over HTTP records docs, ACLs and delta token', async () => {
  const { server, seen } = startFakeGraph()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/v1.0`
  try {

  const { store } = openStore()
  const config = { ...DEFAULT_CONFIG }
  const ingestor = new Ingestor({ store, configForBase: () => config, ocr: new DisabledOcr() })
  const base = store.createBase('SP', 'sharepoint', { kind: 'sharepoint', siteId: 's', driveId: 'd1' })

  const client = new GraphClient(
    { tenantId: 't', clientId: 'c', clientSecret: 's', baseUrl, tokenUrl: `http://127.0.0.1:${port}/token` },
  )

  const report = await syncSharePoint(store, ingestor, base.id, { kind: 'sharepoint', siteId: 's', driveId: 'd1' }, client)
  assert.equal(report.failed, 0)
  const docs = store.listDocuments(base.id)
  assert.equal(docs.length, 3)
  assert.equal(store.getMeta(`sp:${base.id}:delta`), 'delta-1')

  const toUser = (id, groups = []) => ({ id, name: id, kind: 'ad', groups, permissions: ['read'] })
  const access = new AccessController({ store, ad: () => undefined, config: () => ({ ...DEFAULT_CONFIG, authMode: 'ad' }) })

  const policy = docs.find(doc => doc.title === 'policy')
  const handbook = docs.find(doc => doc.title === 'handbook')
  const secret = docs.find(doc => doc.title === 'secret')

  assert.deepEqual([...(await access.allowed(toUser('u-alice'), [policy.id, handbook.id, secret.id]))], [policy.id])
  assert.deepEqual([...(await access.allowed(toUser('u-carol', ['g-eng']), [policy.id, handbook.id, secret.id]))], [handbook.id])
  assert.deepEqual([...(await access.allowed(toUser('u-bob'), [policy.id, handbook.id, secret.id]))], [secret.id])

  // Second sync uses the stored delta token and sees no changes.
  seen.deltaTokens.length = 0
  await syncSharePoint(store, ingestor, base.id, { kind: 'sharepoint', siteId: 's', driveId: 'd1' }, client)
  assert.equal(seen.deltaTokens[0], 'delta-1')

  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})
