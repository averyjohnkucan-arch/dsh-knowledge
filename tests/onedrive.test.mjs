import test from 'node:test'
import assert from 'node:assert/strict'
import { GraphClient } from '../lib/testing.js'

const fetchImpl = async (url) => {
  const target = new URL(String(url))
  if (target.hostname === 'login.microsoftonline.com') {
    return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
  }
  const path = target.pathname
  if (path.startsWith('/v1.0/users/')) {
    return new Response(JSON.stringify({ id: 'drive-onedrive' }), { status: 200 })
  }
  return new Response('not found', { status: 404 })
}

test('resolveDrive treats a UPN as a OneDrive drive', async () => {
  const client = new GraphClient({ tenantId: 't', clientId: 'c', clientSecret: 's' }, fetchImpl)
  const resolved = await client.resolveDrive('alice@contoso.com')
  assert.equal(resolved.driveId, 'drive-onedrive')
  assert.equal(resolved.siteId, 'onedrive:alice@contoso.com')
  assert.equal(resolved.oneDrive, true)
})

test('resolveDrive derives a UPN from a personal-site URL', async () => {
  const client = new GraphClient({ tenantId: 't', clientId: 'c', clientSecret: 's' }, fetchImpl)
  const resolved = await client.resolveDrive('https://contoso-my.sharepoint.com/personal/alice_contoso_com')
  assert.equal(resolved.siteId, 'onedrive:alice@contoso.com')
})
