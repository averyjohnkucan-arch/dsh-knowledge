import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashPassword, verifyPassword, MockAdBackend, permissionsFor } from '../lib/testing.js'
import { tempDir } from './helpers.mjs'

test('local password hashing', () => {
  const stored = hashPassword('correct horse battery')
  assert.ok(verifyPassword('correct horse battery', stored))
  assert.ok(!verifyPassword('wrong password', stored))
  assert.ok(!verifyPassword('correct horse battery', 'not-a-hash'))
})

test('mock AD: login, groups and path globs', async () => {
  const dir = tempDir()
  const file = join(dir, 'ad-mock.json')
  writeFileSync(file, JSON.stringify({
    users: {
      'alice@corp.example': { password: 'pw-alice', groups: ['KB-Readers'], paths: ['Engineering/**'] },
      'bob@corp.example': { password: 'pw-bob', groups: ['KB-Readers'], paths: [] },
    },
  }))
  const ad = await MockAdBackend.load(file)
  const alice = await ad.login('alice@corp.example', 'pw-alice')
  assert.deepEqual(await ad.groups(alice.ticket), ['KB-Readers'])
  assert.deepEqual(await ad.checkAccess(alice.ticket, [
    { server: 'fs01', share: 'Dept', parts: ['Engineering', 'spec.md'], directory: false },
    { server: 'fs01', share: 'Dept', parts: ['HR', 'salaries.md'], directory: false },
  ]), [true, false])
  await assert.rejects(() => ad.login('alice@corp.example', 'nope'), /sign-in failed/)
})

test('policy maps groups to permissions', () => {
  const policy = { read: ['KB-Readers'], settings: ['KB-Admins'], sync: [], models: [], policy: [] }
  assert.deepEqual(permissionsFor(['kb-readers'], policy), ['read'])
  assert.deepEqual(permissionsFor(['KB-Readers', 'KB-Admins'], policy).sort(), ['read', 'settings'])
  assert.deepEqual(permissionsFor([], policy), [])
})
