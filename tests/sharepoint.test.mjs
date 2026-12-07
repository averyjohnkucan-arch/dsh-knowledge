import test from 'node:test'
import assert from 'node:assert/strict'
import { GraphClient, syncSharePoint, Ingestor, DEFAULT_CONFIG, DisabledOcr } from '../lib/testing.js'
import { openStore } from './helpers.mjs'

test('sharepoint: delta sync downloads, indexes and stores ACLs', async () => {
  const { store } = openStore()
  const config = { ...DEFAULT_CONFIG }
  const ingestor = new Ingestor({ store, configForBase: () => config, ocr: new DisabledOcr() })
  const base = store.createBase('SP', 'sharepoint', { kind: 'sharepoint', siteId: 'site1', driveId: 'drive1' })

  const routes = {
    'POST /t/oauth2/v2.0/token': () => ({ access_token: 'tok', expires_in: 3600 }),
    'GET /v1.0/drives/drive1/root/delta': () => ({
      value: [{
        id: 'item1', name: 'policy.md', size: 20, file: { mimeType: 'text/markdown' },
        parentReference: { path: '/drives/drive1/root:/Policies' }, lastModifiedDateTime: '2026-01-01T00:00:00Z',
      }],
      deltaLink: 'https://graph.microsoft.com/v1.0/drives/drive1/root/delta?token=delta-1',
    }),
    'GET /v1.0/drives/drive1/items/item1/content': () => 'text: # Policy\n\nTravel is reimbursed.',
    'GET /v1.0/drives/drive1/items/item1/permissions': () => ({
      value: [{ roles: ['read'], grantedToV2: { user: { id: 'u1' } } }],
    }),
  }

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    const method = (init.method ?? 'GET').toUpperCase()
    const key = `${method} ${parsed.pathname}`
    const handler = routes[key]
    if (!handler) return new Response('not found', { status: 404 })
    const value = handler()
    if (typeof value === 'string' && value.startsWith('text:')) {
      return new Response(value.slice(5), { status: 200 })
    }
    return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const client = new GraphClient({ tenantId: 't', clientId: 'c', clientSecret: 's' }, fetchImpl)
  const report = await syncSharePoint(store, ingestor, base.id, { kind: 'sharepoint', siteId: 'site1', driveId: 'drive1' }, client)
  assert.equal(report.failed, 0)
  const docs = store.listDocuments(base.id)
  assert.equal(docs.length, 1)
  assert.match(docs[0].title, /policy/)
  const acl = store.aclForDocument(docs[0].id).map(entry => ({ kind: entry.kind, principal: entry.principal, permission: entry.permission }))
  assert.deepEqual(acl, [{ kind: 'user', principal: 'u1', permission: 'read' }])
})
