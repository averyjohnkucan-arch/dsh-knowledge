import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Batch-level OpenVINO embedding worker pinned to the Intel iGPU. */
export interface IgpuEmbedderOptions {
  readonly python: string
  readonly modelDir: string
  readonly workerPath: string
  readonly device?: string
  readonly timeoutMs?: number
}

interface Pending {
  readonly resolve: (vectors: number[][]) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

export class IgpuEmbedder {
  private child: ChildProcess | undefined
  private readonly pending = new Map<number, Pending>()
  private lastDevice: string | undefined
  private sequence = 0
  private buffer = ''
  private disposed = false

  constructor(private readonly options: IgpuEmbedderOptions) {}

  static available(options: IgpuEmbedderOptions): boolean {
    return existsSync(options.python) && existsSync(options.modelDir) && existsSync(options.workerPath)
  }

  private ensure(): ChildProcess {
    if (this.disposed) throw new Error('iGPU embedder disposed')
    if (this.child !== undefined && this.child.exitCode === null) return this.child
    const child = spawn(this.options.python, [this.options.workerPath, this.options.modelDir, this.options.device ?? 'GPU.0'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    if (child.stdout === null || child.stdin === null) throw new Error('iGPU worker stdio unavailable')
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onData(chunk))
    child.on('exit', () => this.failAll(new Error('iGPU embedding worker exited')))
    child.on('error', error => this.failAll(error))
    this.child = child
    return child
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const newline = this.buffer.indexOf('\n')
      if (newline < 0) return
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line === '') continue
      let message: { id?: number; vectors?: number[][]; error?: string; device?: string }
      try {
        message = JSON.parse(line) as typeof message
      } catch {
        continue
      }
      const id = message.id
      if (typeof id !== 'number') continue
      const pending = this.pending.get(id)
      if (pending === undefined) continue
      clearTimeout(pending.timer)
      this.pending.delete(id)
      if (message.error !== undefined) pending.reject(new Error(message.error))
      else {
        if (typeof message.device === 'string') {
          if (message.device !== this.lastDevice) console.error(`[kb-embed] worker device ${message.device}`)
          this.lastDevice = message.device
        }
        pending.resolve(message.vectors ?? [])
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    const child = this.ensure()
    const id = ++this.sequence
    const timeoutMs = this.options.timeoutMs ?? 300_000
    const response = new Promise<number[][]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`iGPU embedding timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
    })
    if (child.stdin === null) throw new Error('iGPU worker stdin unavailable')
    child.stdin.write(JSON.stringify({ id, texts }) + '\n')
    return response
  }

  status(): { modelDir: string; device: string | undefined; lastDevice: string | undefined } {
    return { modelDir: this.options.modelDir, device: this.options.device, lastDevice: this.lastDevice }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.failAll(new Error('iGPU embedder disposed'))
    const child = this.child
    this.child = undefined
    if (child !== undefined) await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGTERM') })
  }
}

/** Nearest directory containing package.json (works from src/ and lib/). */
function packageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(directory, 'package.json'))) return directory
    directory = dirname(directory)
  }
  return process.cwd()
}

/** Bundled OpenVINO worker (src/ in a checkout, lib/ in a packed install). */
export function defaultIgpuWorkerPath(): string {
  const root = packageRoot()
  for (const relativePath of [join('lib', 'runtime', 'embed', 'ov_embed.py'), join('src', 'runtime', 'embed', 'ov_embed.py')]) {
    const candidate = join(root, relativePath)
    if (existsSync(candidate)) return candidate
  }
  return join(root, 'lib', 'runtime', 'embed', 'ov_embed.py')
}

/** Managed location for the OpenVINO model and its virtual environment. */
function managedIgpuRoot(): string {
  const home = process.env.DSH_HOME?.trim() !== undefined && process.env.DSH_HOME?.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'knowledge-igpu')
}

export function resolveIgpuModelDir(configured: string): string | undefined {
  const candidates: string[] = []
  if (configured !== '') candidates.push(configured)
  candidates.push(join(managedIgpuRoot(), 'model'))
  for (const directory of candidates) {
    if (existsSync(join(directory, 'openvino_model.xml'))) return directory
  }
  return undefined
}

export function resolveIgpuPython(configured: string): string {
  const candidates: string[] = []
  if (configured.trim() !== '') candidates.push(configured.trim())
  candidates.push(join(managedIgpuRoot(), 'venv', 'bin', 'python'), '/tmp/ov/bin/python')
  for (const executable of candidates) {
    if (existsSync(executable)) return executable
  }
  return candidates[0] ?? '/tmp/ov/bin/python'
}
