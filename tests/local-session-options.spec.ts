import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_MODEL_PINS } from '../src/knowledge/local-model-runtime.js'
import { localSessionOptions } from '../src/knowledge/local-session-options.js'
import { modelArtifactFingerprint } from '../src/knowledge/model-fingerprint.js'

// Exercise the actual worker entry points without loading ONNX or contacting the Hub.
const fixture = `
  import { mkdir, writeFile } from 'node:fs/promises'
  import { join } from 'node:path'
  export const env = {}
  async function observe(model, options) {
    process.send({ model, options: options.session_options, localOnly: options.local_files_only,
      allowRemoteModels: env.allowRemoteModels, useFSCache: env.useFSCache })
    if (!options.local_files_only) {
      const root = join(env.cacheDir, model)
      await mkdir(join(root, 'onnx'), { recursive: true })
      for (const path of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
        await writeFile(join(root, path), '{}')
      }
    }
    return { async dispose() { process.send({ disposed: true }) } }
  }
  export const pipeline = (_task, model, options) => observe(model, options)
  export const AutoModel = { from_pretrained: observe }
  export const AutoTokenizer = { from_pretrained() {
    process.send({ tokenizer: true })
    if (process.env.TOKENIZER_ERROR) throw new Error(process.env.TOKENIZER_ERROR)
    return {}
  } }
`

async function buildWorker(dir: string, file: string, setup = '') {
  const entry = join(dir, file + '.cjs')
  await build({
    stdin: {
      contents: `import './${file}'\n${setup}`,
      resolveDir: fileURLToPath(new URL('../src/knowledge', import.meta.url)),
    },
    outfile: entry, bundle: true, platform: 'node', format: 'cjs',
    plugins: [{ name: 'observe-model-load', setup(builder) {
      builder.onResolve({ filter: /^@huggingface\/transformers$/ }, () => ({ path: 'transformers', namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: fixture }))
    } }],
  })
  return entry
}

type Observation = { model: string; options: unknown; localOnly?: boolean; allowRemoteModels?: boolean; useFSCache?: boolean }
async function request(entry: string, operation: 'load' | 'download' | 'embed', settings: { tokenizerError?: string; modelId?: string; hfEndpoint?: string } = {}) {
  const cacheDir = join(dirname(entry), 'cache')
  const { modelId = 'test/model', tokenizerError = '', hfEndpoint } = settings
  const child = fork(entry, [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', DSH_KNOWLEDGE_ONNX_THREADS: '', TOKENIZER_ERROR: tokenizerError },
  })
  let stderr = ''
  child.stderr?.on('data', data => { stderr += data.toString() })
  const exit = once(child, 'exit')
  const loads: Observation[] = []
  let disposed = false
  let tokenizer = false
  let error: string | undefined
  try {
    const complete = new Promise<boolean>((resolve, reject) => {
      child.on('message', (message: Observation & { disposed?: boolean; tokenizer?: boolean; ok?: boolean; error?: { message: string } }) => {
        if (message.model) loads.push(message)
        if (message.disposed) disposed = true
        if (message.tokenizer) tokenizer = true
        if (message.error) error = message.error.message
        if (message.ok !== undefined) resolve(message.ok)
      })
      child.once('error', reject)
      child.once('exit', () => reject(new Error('worker exited before replying: ' + stderr)))
    })
    child.send({ protocolVersion: 1, id: 1, operation, modelId, cacheDir, cpuThreads: 5, hfEndpoint })
    return { ok: await complete, loads, disposed, tokenizer, error }
  } finally {
    child.kill()
    await exit
  }
}

describe('local ONNX session options (#95)', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('keeps the arena disabled for automatic, explicit and default thread counts', () => {
    vi.stubEnv('DSH_KNOWLEDGE_ONNX_THREADS', undefined)
    expect(localSessionOptions(6)).toEqual({ enableCpuMemArena: false, intraOpNumThreads: 6 })
    vi.stubEnv('DSH_KNOWLEDGE_ONNX_THREADS', '2')
    expect(localSessionOptions(6)).toEqual({ enableCpuMemArena: false, intraOpNumThreads: 2 })
    vi.stubEnv('DSH_KNOWLEDGE_ONNX_THREADS', '0')
    expect(localSessionOptions(6)).toEqual({ enableCpuMemArena: false })
  })

  it.each(['embed-worker.ts', 'rerank-process.ts'])('passes both options on cold and cached loads in %s', async file => {
    const dir = await mkdtemp(join(tmpdir(), 'local-session-contract-'))
    try {
      const entry = await buildWorker(dir, file)
      const model = join(dir, 'cache', 'test/model')
      const options = { enableCpuMemArena: false, intraOpNumThreads: 5 }
      const cold = await request(entry, file === 'embed-worker.ts' ? 'download' : 'load')
      expect(cold.ok).toBe(true)
      expect(cold.loads[0]).toMatchObject({ model: 'test/model', options, allowRemoteModels: true, useFSCache: true })
      if (file === 'embed-worker.ts') expect(cold.loads[1]).toMatchObject({ model, options })
      expect(await request(entry, 'load')).toMatchObject({ ok: true, loads: [{ model, options }] })
      if (file === 'rerank-process.ts') {
        const weights = join(model, 'onnx/model_quantized.onnx')
        expect(await request(entry, 'load', { tokenizerError: 'failed to allocate memory' })).toMatchObject({ ok: false, disposed: true })
        expect(await readFile(weights, 'utf8')).toBe('{}')
        expect(await request(entry, 'load', { tokenizerError: 'corrupt tokenizer' })).toMatchObject({ ok: false, disposed: true })
        await expect(readFile(weights)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})

it.each([
  ['embed-worker.ts', 'Xenova/bge-small-en-v1.5', 'download'],
  ['rerank-process.ts', 'Xenova/bge-reranker-base', 'load'],
] as const)('authenticates both mirror bytes and cached bytes before native load in %s', async (file, modelId, operation) => {
  const dir = await mkdtemp(join(tmpdir(), 'local-pinned-model-'))
  const model = join(dir, 'cache', modelId)
  const pin = LOCAL_MODEL_PINS[modelId]
  const prefix = `/mirror/${modelId}/resolve/${pin.revision}/`
  const weights = 'onnx/model_quantized.onnx'
  const files = Object.keys(pin.files)
  const requests: string[] = []
  let substitute = true
  const mirror = createServer((req, res) => {
    requests.push(req.url!)
    const name = req.url!.slice(prefix.length)
    if (!req.url!.startsWith(prefix) || !files.includes(name)) { res.writeHead(404).end(); return }
    res.end(substitute && name === weights ? '!' + name.slice(1) : name)
  })
  try {
    // Give the child tiny, known-good digests. Keep the real hashing,
    // pinned revision lookup, file handling and IPC entry points intact.
    const digests = Object.fromEntries(files.map(name => [name, createHash('sha256').update(name).digest('hex')]))
    const entry = await buildWorker(dir, file, `
      import { LOCAL_MODEL_PINS } from './local-model-runtime.ts'
      Object.assign(LOCAL_MODEL_PINS['${modelId}'].files, ${JSON.stringify(digests)})
    `)
    mirror.listen(0, '127.0.0.1')
    await once(mirror, 'listening')
    const address = mirror.address()
    if (!address || typeof address === 'string') throw new Error('missing local mirror port')
    const settings = { modelId, hfEndpoint: `http://127.0.0.1:${address.port}/mirror/` }
    const rejected = { ok: false, loads: [], tokenizer: false, error: expect.stringMatching(/integrity verification for onnx/) }
    expect(await request(entry, operation, settings)).toMatchObject(rejected)
    await expect(readFile(join(model, weights))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(requests).toEqual(files.map(name => prefix + name))

    substitute = false
    const trusted = { ok: true, loads: [{ model, localOnly: true, allowRemoteModels: false, useFSCache: false }] }
    expect(await request(entry, operation, settings)).toMatchObject(trusted)
    requests.length = 0
    expect(await request(entry, 'load', settings)).toMatchObject(trusted)

    const path = join(model, weights)
    const timestamp = new Date('2024-01-01T00:00:00Z')
    await utimes(path, timestamp, timestamp)
    const before = await modelArtifactFingerprint(model, '')
    await writeFile(path, '!' + weights.slice(1))
    await utimes(path, timestamp, timestamp)
    expect(await modelArtifactFingerprint(model, '')).toEqual(before)
    expect(await request(entry, file === 'embed-worker.ts' ? 'embed' : 'load', settings)).toMatchObject(rejected)
    expect(requests).toEqual([])
  } finally {
    mirror.close()
    await rm(dir, { recursive: true, force: true })
  }
})
