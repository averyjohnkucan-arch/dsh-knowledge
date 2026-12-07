/**
 * End-to-end AD check against a running Harness with a Samba AD lab.
 *
 *   KB_AD_URL=http://127.0.0.1:3092 node scripts/ad-e2e.mjs
 *
 * Assumes the lab in docs/ad-lab.md: users alice (KB-Readers) and bob
 * (KB-Readers, KB-Admins), bases named "Engineering" and "HR".
 */
const base = process.env.KB_AD_URL ?? 'http://127.0.0.1:3092'
const alice = { username: process.env.KB_ALICE ?? 'alice@KB.EXAMPLE', password: process.env.KB_ALICE_PW ?? 'AlicePw!2026' }
const bob = { username: process.env.KB_BOB ?? 'bob@KB.EXAMPLE', password: process.env.KB_BOB_PW ?? 'BobPw!2026' }

let failures = 0
const ok = (name, condition, detail = '') => {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!condition) failures++
}

async function request(cookie, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(init.headers ?? {}),
    },
  })
  const body = await response.json()
  if (!response.ok || body.ok !== true) throw new Error(`${path}: ${body?.error?.message ?? response.status}`)
  return body.value
}

async function login(credentials) {
  const response = await fetch(`${base}/knowledge/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
  })
  const body = await response.json()
  if (!response.ok || body.ok !== true) throw new Error(`login failed: ${body?.error?.message ?? response.status}`)
  return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
}

const cookieAlice = await login(alice)
const statusAlice = await request(cookieAlice, '/knowledge/status')
ok('alice signs in with AD groups', statusAlice.auth.user.groups.includes('KB-Readers'), statusAlice.auth.user.groups.join(','))

const bases = await request(cookieAlice, '/knowledge/bases')
const engineering = bases.find(entry => entry.name === 'Engineering')
const hr = bases.find(entry => entry.name === 'HR')
ok('bases are visible', Boolean(engineering && hr))

const travel = await request(cookieAlice, `/knowledge/bases/${engineering.id}/search`, { method: 'POST', body: JSON.stringify({ query: 'travel', topK: 4 }) })
ok('alice reads Engineering', travel.hits.some(hit => /travel/i.test(hit.title)), `${travel.hits.length} hit(s)`)

// Make sure the shared toggle starts off, then prove the ACL denial.
const cookieBob = await login(bob)
await request(cookieBob, `/knowledge/bases/${hr.id}`, { method: 'PATCH', body: JSON.stringify({ shared: false }) })

const denied = await request(cookieAlice, `/knowledge/bases/${hr.id}/search`, { method: 'POST', body: JSON.stringify({ query: 'salary', topK: 4 }) })
ok('alice is denied HR by SMB ACL', denied.hits.length === 0 && (denied.acl?.hidden ?? 0) >= 1, `hidden=${denied.acl?.hidden}`)

const bobHr = await request(cookieBob, `/knowledge/bases/${hr.id}/search`, { method: 'POST', body: JSON.stringify({ query: 'salary', topK: 4 }) })
ok('bob (admin) reads HR', bobHr.hits.some(hit => /salaries/i.test(hit.title)))

await request(cookieBob, `/knowledge/bases/${hr.id}`, { method: 'PATCH', body: JSON.stringify({ shared: true }) })
const sharedHr = await request(cookieAlice, `/knowledge/bases/${hr.id}/search`, { method: 'POST', body: JSON.stringify({ query: 'salary', topK: 4 }) })
ok('shared base is readable by alice', sharedHr.hits.some(hit => /salaries/i.test(hit.title)))

await request(cookieBob, `/knowledge/bases/${hr.id}`, { method: 'PATCH', body: JSON.stringify({ shared: false }) })

console.log(failures === 0 ? '\nAll AD checks passed.' : `\n${failures} AD check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
