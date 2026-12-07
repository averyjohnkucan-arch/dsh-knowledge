import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AccessController, MockAdBackend, setTicket, DEFAULT_CONFIG } from '../lib/testing.js'
import { openStore, tempDir } from './helpers.mjs'

test('folder ACL: allowed and denied documents', async () => {
  const { store } = openStore()
  const dir = tempDir()
  const file = join(dir, 'ad.json')
  writeFileSync(file, JSON.stringify({
    users: { 'alice@corp.example': { password: 'pw', groups: ['KB-Readers'], paths: ['Engineering/**'] } },
  }))
  const ad = await MockAdBackend.load(file)
  const config = { ...DEFAULT_CONFIG, authMode: 'ad' }
  const access = new AccessController({ store, ad: () => ad, config: () => config })

  const base = store.createBase('Share', 'folder', { kind: 'folder', root: '/mnt/share', smb: { server: 'fs01', share: 'Dept', prefix: '' } })
  const allowedDoc = store.upsertDocument({ baseId: base.id, relPath: 'Engineering/spec.md', title: 'Spec', mime: 'text/markdown', sha256: 'aaa' })
  const deniedDoc = store.upsertDocument({ baseId: base.id, relPath: 'HR/salaries.md', title: 'Salaries', mime: 'text/markdown', sha256: 'bbb' })

  const user = { id: 'alice@corp.example', name: 'Alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'] }
  setTicket(user.id, 'mock:alice@corp.example')
  const allowed = await access.allowed(user, [allowedDoc.id, deniedDoc.id])
  assert.deepEqual([...allowed], [allowedDoc.id])
})

test('sharepoint ACL: matches user and group principals', async () => {
  const { store } = openStore()
  const config = { ...DEFAULT_CONFIG, authMode: 'ad' }
  const access = new AccessController({ store, ad: () => undefined, config: () => config })
  const base = store.createBase('SP', 'sharepoint', { kind: 'sharepoint', siteId: 's', driveId: 'd' })
  const userDoc = store.upsertDocument({ baseId: base.id, relPath: 'a.md', title: 'A', mime: 'text/markdown' })
  const groupDoc = store.upsertDocument({ baseId: base.id, relPath: 'b.md', title: 'B', mime: 'text/markdown' })
  const noneDoc = store.upsertDocument({ baseId: base.id, relPath: 'c.md', title: 'C', mime: 'text/markdown' })
  store.replaceAcl(userDoc.id, [{ kind: 'user', principal: 'alice@corp.example', permission: 'read' }])
  store.replaceAcl(groupDoc.id, [{ kind: 'group', principal: 'grp-1', permission: 'read' }])
  const user = { id: 'alice@corp.example', name: 'Alice', kind: 'ad', groups: ['grp-1'], permissions: ['read'] }
  const allowed = await access.allowed(user, [userDoc.id, groupDoc.id, noneDoc.id])
  assert.deepEqual(new Set(allowed), new Set([userDoc.id, groupDoc.id]))
})

test('shared bases bypass per-user ACL checks', async () => {
  const { store } = openStore()
  const dir = tempDir()
  const file = join(dir, 'ad.json')
  writeFileSync(file, JSON.stringify({
    users: { 'alice@corp.example': { password: 'pw', groups: ['KB-Readers'], paths: ['Engineering/**'] } },
  }))
  const ad = await MockAdBackend.load(file)
  const config = { ...DEFAULT_CONFIG, authMode: 'ad' }
  const access = new AccessController({ store, ad: () => ad, config: () => config })
  const base = store.createBase('Shared', 'folder', { kind: 'folder', root: '/mnt/share', smb: { server: 'fs01', share: 'Dept', prefix: '' } })
  const doc = store.upsertDocument({ baseId: base.id, relPath: 'HR/salaries.md', title: 'Salaries', mime: 'text/markdown', sha256: 'ccc' })
  const user = { id: 'alice@corp.example', name: 'Alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'] }
  setTicket(user.id, 'mock:alice@corp.example')

  let allowed = await access.allowed(user, [doc.id])
  assert.equal(allowed.size, 0)

  store.updateBase(base.id, { config: { shared: true } })
  access.clear()
  allowed = await access.allowed(user, [doc.id])
  assert.equal(allowed.size, 1)
})
