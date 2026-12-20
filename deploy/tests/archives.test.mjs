import test from 'node:test'
import { basename, dirname } from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { checkReleaseArchive } from '../../scripts/release-modes.mjs'

test('native archive ships readable code, directories and the example role mapping', async () => {
  const archive = execFileSync(process.execPath, ['deploy/pack-server.mjs'], { encoding: 'utf8' }).trim()
  const entries = checkReleaseArchive(archive)
  assert.ok(entries.some(row => row.endsWith('/lib/')))
  assert.ok(entries.some(row => row.endsWith('/deploy/server.mjs')))
  const guide = await readFile('deploy/README.md', 'utf8')
  const examples = Array.from(guide.matchAll(/\]\(([\w./-]+\.example\.json)\)/g), match => match[1])
  for (const path of [...examples, 'roles.example.json', 'compose.yaml', 'chat.patch.yml']) {
    assert.ok(entries.some(row => row.endsWith('/deploy/' + path)), 'Missing ' + path)
  }
  const dockerfile = await readFile('deploy/Dockerfile', 'utf8')
  for (const line of dockerfile.split('\n').filter(line => line.startsWith('COPY '))) {
    assert.match(line, /^COPY --chown=node:node /)
  }
  const { version } = JSON.parse(await readFile('package.json', 'utf8'))
  const roles = execFileSync('tar', ['-xOzf', './' + basename(archive), 'dsh-knowledge-server-' + version + '/deploy/roles.example.json'], { cwd: dirname(archive) })
  assert.deepEqual(JSON.parse(roles.toString()), JSON.parse(await readFile('deploy/roles.example.json', 'utf8')))
})
