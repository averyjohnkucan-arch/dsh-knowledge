import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, linkSync, existsSync, statSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { evaluateBuildPolicy } from '../scripts/verify-build-policy.mjs'
import { MINERU_RUNTIME_VERSION } from '../src/knowledge/mineru-manifest.js'

describe('repository install approvals', () => {
  it.each([
    'scripts/embedding-runtime-requirements.txt',
    'src/runtime/ocr3/requirements.txt',
    'src/runtime/mineru/bootstrap.txt',
    'src/runtime/mineru/requirements.txt',
  ])('pins every requirement and artifact digest in %s', file => {
    const entries = readFileSync(file, 'utf8').replace(/\\\r?\n/g, ' ').split(/\r?\n/)
      .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    expect(entries.length).toBeGreaterThan(0)
    if (file.endsWith('/ocr3/requirements.txt')) {
      const pin = JSON.parse(readFileSync('src/runtime/ocr3/release.json', 'utf8')).release.runtimeLock
      const versions = entries.map(entry => entry.split(/\s+/)[0]).join('\n') + '\n'
      expect(createHash('sha256').update(versions).digest('hex')).toBe(pin.sha256)
    }
    for (const entry of entries) {
      const [requirement, ...hashes] = entry.split(/\s+--hash=/)
      expect(requirement).toMatch(/^[\w.-]+==[\w.+-]+(?:\s*;.+)?$/)
      expect(hashes.length).toBeGreaterThan(0)
      for (const hash of hashes) expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/)
    }
    if (file.endsWith('/mineru/requirements.txt')) {
      expect(entries.some(entry => entry.startsWith('mineru==' + MINERU_RUNTIME_VERSION + ' '))).toBe(true)
    }
  })

  it('rejects extra decisions and alternate duplicate headings', () => {
    const valid = readFileSync('pnpm-workspace.yaml', 'utf8')
    expect(evaluateBuildPolicy(valid).ok).toBe(true)
    for (const more of ['  surprise: true', '  other: false', '"allowBuilds": { surprise: true }', 'allowBuilds: {}']) {
      expect(evaluateBuildPolicy(valid + '\n' + more).ok).toBe(false)
    }
  })
})

describe.skipIf(process.platform === 'win32')('profile installer', () => {
  let home, workspace
  const digest = () => createHash('sha256').update(readFileSync(join(home, 'plugin.tgz'))).digest('hex')
  const install = (name = 'web', options = {}) => spawnSync('sh', [
    'scripts/install-plugin.sh', ...(options.allow ? ['--allow-unverified'] : []), name, join(home, 'plugin.tgz'),
  ], {
    env: { ...process.env, PATH: home + ':' + process.env.PATH, DSH_HOME: home,
      KB_ARCHIVE_SHA256: 'pin' in options ? options.pin : digest() }, encoding: 'utf8',
  })
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kb-install-policy-'))
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    workspace = join(home, 'profiles', 'web', 'pnpm-workspace.yaml')
    writeFileSync(join(home, 'dsh'), `#!/bin/sh
set -eu
printf ok > "$DSH_HOME/invoked"
profile="$DSH_HOME/profiles/$3"
root="$profile/node_modules/dsh-knowledge"
mkdir -p "$root"
[ -f "$profile/package.json" ] || echo '{"dependencies":{"dsh-knowledge":"file:plugin.tgz"}}' > "$profile/package.json"
cp "$DSH_HOME/package/"* "$root/"
`, { mode: 0o700 })
    mkdirSync(join(home, 'package'))
    writeFileSync(join(home, 'package', 'package.json'), '{"name":"dsh-knowledge","version":"1.0.0","exports":{"./knowledge":"./index.js"}}')
    writeFileSync(join(home, 'package', 'index.js'), 'export default 1')
    writeFileSync(join(home, 'package', 'worker.js'), 'const revision = 2')
    expect(spawnSync('tar', ['-czf', 'plugin.tgz', 'package'], { cwd: home }).status).toBe(0)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))
  it('requires a trusted pin before changing the profile unless explicitly opted out', () => {
    const missing = install('web', { pin: undefined })
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toContain('KB_ARCHIVE_SHA256')
    expect(existsSync(workspace)).toBe(false)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    const result = install('web', { pin: undefined, allow: true })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('KB_ARCHIVE_SHA256')
    expect(result.stderr).toContain('Computed SHA-256: ' + digest())
  })
  it('checks the reviewed archive digest before changing the profile', () => {
    for (const pin of ['', '0'.repeat(64)]) expect(install('web', { pin, allow: true }).status).not.toBe(0)
    expect(existsSync(workspace)).toBe(false)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(install().status).toBe(0)
  })
  it('installs the retained reviewed bytes when the original changes before pnpm reads it', () => {
    const approved = digest()
    writeFileSync(join(home, 'dsh'), `#!/bin/sh
set -eu
printf replaced > "$DSH_HOME/plugin.tgz"
printf '%s' "$5" > "$DSH_HOME/invoked"
profile="$DSH_HOME/profiles/$3"
mkdir -p "$profile/node_modules/dsh-knowledge"
tar -xzf "$5" --strip-components=1 -C "$profile/node_modules/dsh-knowledge"
echo '{"dependencies":{"dsh-knowledge":"file:plugin.tgz"}}' > "$profile/package.json"
`)
    expect(install().status).toBe(0)
    const reviewed = readFileSync(join(home, 'invoked'), 'utf8')
    expect(digest()).not.toBe(approved)
    expect(createHash('sha256').update(readFileSync(reviewed)).digest('hex')).toBe(approved)
    expect(statSync(reviewed).mode & 0o777).toBe(0o400)
  })
  it('rejects a symlinked archive cache', () => {
    symlinkSync(home, join(home, 'profiles', 'web', '.dsh-knowledge-archives'))
    expect(install().status).not.toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
  })
  it.each(['symlink', 'hardlink', '/absolute', 'package/../escape', 'package/./file', 'package//file'])('rejects %s members before modifying the profile', entry => {
    if (entry === 'symlink' || entry === 'hardlink') {
      const add = entry === 'symlink' ? symlinkSync : linkSync
      add(join(home, 'package', 'index.js'), join(home, 'package', 'link'))
      expect(spawnSync('tar', ['-czf', 'plugin.tgz', 'package'], { cwd: home }).status).toBe(0)
    } else {
      // Rewrite an ordinary tar member and recompute its header checksum.
      const archive = join(home, 'plugin.tgz')
      const bytes = gunzipSync(readFileSync(archive))
      const at = bytes.indexOf('package/index.js')
      expect(at).toBeGreaterThan(0)
      bytes.fill(0, at, at + 100)
      bytes.write(entry, at)
      bytes.fill(32, at + 148, at + 156)
      const sum = bytes.subarray(at, at + 512).reduce((a, b) => a + b, 0)
      bytes.write(sum.toString(8).padStart(6, '0') + '\0 ', at + 148)
      writeFileSync(archive, gzipSync(bytes))
    }
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unsafe archive member')
    expect(existsSync(workspace)).toBe(false)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
  })
  it('keeps other settings, user comments and approved builds across repeat installs', () => {
    writeFileSync(workspace, 'packages:\n  - projects/*\n# custom\nallowBuilds:\n  unrelated: true\n  sharp: true\nnodeLinker: isolated\n')
    const installed = install()
    expect(installed.status).toBe(0)
    expect(installed.stdout).toContain('dsh --profile web')
    const text = readFileSync(workspace, 'utf8')
    expect(text).toContain('projects/*\n# custom')
    expect(text).toContain('unrelated: true')
    expect(text).toContain('nodeLinker: isolated')
    expect(text).toContain('onnxruntime-node: true')
    expect(text.match(/sharp: true/g)).toHaveLength(1)
    expect(install().status).toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(text)
  })
  it.each([
    '  "onnxruntime-node@1.30.0": false',
    '  sharp: true\n  sharp@0.34.0: false',
    '  tesseract.js@6: true\n  tesseract.js: false',
  ])('leaves overlapping version policies for manual review (%s)', entry => {
    const original = `allowBuilds:\n${entry}\n`
    writeFileSync(workspace, original)
    expect(install().status).not.toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(original)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
  })
  it('rejects an explicit denial, a path traversal and symlinked profile', () => {
    const original = 'allowBuilds:\n  onnxruntime-node: false\n'
    writeFileSync(workspace, original)
    expect(install().status).not.toBe(0)
    expect(readFileSync(workspace, 'utf8')).toBe(original)
    expect(install('../escape').status).not.toBe(0)
    expect(existsSync(join(home, 'escape'))).toBe(false)
    symlinkSync(home, join(home, 'profiles', 'link'))
    expect(install('link').status).not.toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
  })
  it('rejects an explicitly empty profile before invoking the CLI', () => {
    const result = install('')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Invalid DSH profile name')
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(existsSync(join(home, 'profiles', 'knowledge'))).toBe(false)
  })
  it('auto-selects an archive only when the archive argument is absent', () => {
    writeFileSync(join(home, 'dsh-knowledge-old.tgz'), readFileSync(join(home, 'plugin.tgz')))
    const run = (...args) => spawnSync('sh', [resolve('scripts/install-plugin.sh'), 'web', ...args], {
      cwd: home, env: { ...process.env, PATH: home + ':' + process.env.PATH, DSH_HOME: home, KB_ARCHIVE_SHA256: digest() }, encoding: 'utf8',
    })
    for (const name of ['mistyped-artifact', 'missing.tgz', '']) expect(run(name).status).not.toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(false)
    expect(run().status).toBe(0)
    expect(existsSync(join(home, 'invoked'))).toBe(true)
  })
  it('never reports success when the CLI leaves no profile manifest', () => {
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n')
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('regular profile manifest')
    expect(result.stdout).not.toContain('start it with')
  })
  it.each(['no dependency', 'wrong package', 'missing entry'])('rejects a no-op CLI with %s before enabling bundles', failure => {
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n')
    const profile = join(home, 'profiles', 'web')
    const root = join(profile, 'node_modules', 'dsh-knowledge')
    mkdirSync(root, { recursive: true })
    const original = failure === 'no dependency' ? '{}' : '{"dependencies":{"dsh-knowledge":"file:plugin.tgz"}}'
    writeFileSync(join(profile, 'package.json'), original)
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: failure === 'wrong package' ? 'unrelated' : 'dsh-knowledge', exports: { './knowledge': './index.js' },
    }))
    if (failure !== 'missing entry') writeFileSync(join(root, 'index.js'), '')
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stdout).not.toContain('start it with')
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe(original)
  })
  it.each(['index.js', 'worker.js'])('rejects a stale %s in a same-version upgrade', file => {
    expect(install().status).toBe(0)
    writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n')
    writeFileSync(join(home, 'profiles', 'web', 'node_modules', 'dsh-knowledge', file), 'const revision = 1')
    const result = install()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('differs from the selected archive: ' + file)
    expect(result.stdout).not.toContain('start it with')
  })
  it('creates a fresh profile with only reviewed build decisions', () => {
    expect(install('new-profile').status).toBe(0)
    const pkg = JSON.parse(readFileSync(join(home, 'profiles', 'new-profile', 'package.json'), 'utf8'))
    expect(pkg.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-knowledge'])
    const text = readFileSync(join(home, 'profiles', 'new-profile', 'pnpm-workspace.yaml'), 'utf8')
    expect(evaluateBuildPolicy(text).ok).toBe(true)
  })
})


it.skipIf(process.platform === 'win32')('publishes a private model registry without following predictable staging symlinks', async () => {
  const { setLocalModelCacheDir } = await import('../src/knowledge/embed.js')
  const { deleteLocalModel } = await import('../src/knowledge/localModels.js')
  const root = mkdtempSync(join(tmpdir(), 'kb-model-registry-'))
  const registry = join(root, '.dsh-rerank-models.json')
  const target = join(root, 'other')
  const now = vi.spyOn(Date, 'now').mockReturnValue(12345)
  try {
    setLocalModelCacheDir(root)
    writeFileSync(target, 'unchanged')
    symlinkSync(target, registry + '.tmp-' + process.pid + '-' + Date.now())
    writeFileSync(registry, JSON.stringify({ schemaVersion: 1, rerankers: [{ id: 'test/model', addedAt: 1 }] }))
    await deleteLocalModel('test/model')
    expect(readFileSync(target, 'utf8')).toBe('unchanged')
    expect(statSync(registry).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(registry, 'utf8')).rerankers).toEqual([])
  } finally {
    now.mockRestore()
    setLocalModelCacheDir(undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32' || spawnSync('python3', ['-V']).status !== 0)('uses a shared private lock and refuses a symlink during model publication', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-publish-model-'))
  try {
    const stage = join(root, 'stage')
    const model = join(root, 'model')
    const lock = join(root, '.kb-model-install.lock')
    const code = readFileSync('scripts/setup-local-embeddings.sh', 'utf8').split("<<'PUBLISH_MODEL'\n")[1].split('\nPUBLISH_MODEL')[0]
    const publish = () => spawnSync('python3', ['-', stage, model], { input: code, encoding: 'utf8' })
    mkdirSync(join(stage, 'model'), { recursive: true })
    symlinkSync(join(root, 'other'), lock)
    expect(publish().status).not.toBe(0)
    expect(existsSync(model)).toBe(false)
    expect(existsSync(join(root, 'other'))).toBe(false)
    rmSync(lock)
    expect(publish().status).toBe(0)
    const info = statSync(lock)
    expect(info.mode & 0o777).toBe(0o600)
    mkdirSync(join(stage, 'model'))
    expect(publish().status).toBe(0)
    expect(statSync(lock).ino).toBe(info.ino)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32' || spawnSync('python3', ['-V']).status !== 0)('restores only the pinned tokenizer inventory after local additions and symlink changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-restore-model-'))
  try {
    const script = join(root, 'restore-embedding-model.py')
    writeFileSync(script, readFileSync('scripts/restore-embedding-model.py'))
    const entry = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
    writeFileSync(join(root, 'embedding-generation.json'), JSON.stringify({ version: 1, artifacts: [{ files: { 'tokenizer.json': entry } }] }))
    const src = join(root, 'source'), target = join(root, 'model')
    mkdirSync(src)
    writeFileSync(join(src, 'tokenizer.json'), 'abc')
    const run = (...args) => spawnSync('python3', [script, ...args], { encoding: 'utf8' }).status
    expect(run('restore', target, '--from-directory', src)).toBe(0)
    expect(run('verify', target)).toBe(0)
    writeFileSync(join(target, 'added_tokens.json'), '{}')
    expect(run('verify', target)).not.toBe(0)
    rmSync(join(target, 'added_tokens.json'))
    rmSync(join(target, 'tokenizer.json'))
    symlinkSync(join(src, 'tokenizer.json'), join(target, 'tokenizer.json'))
    expect(run('verify', target)).not.toBe(0)
    expect(run('restore', join(root, 'clean'), '--from-directory', src)).toBe(0)
    expect(run('verify', join(root, 'clean'))).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
