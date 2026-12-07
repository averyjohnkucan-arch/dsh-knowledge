/**
 * OvisOCR3 — the tuned local pipeline the deployment already installs
 * (`ovisocr3_pipeline worker`, newline-delimited JSON). It replaces the
 * PaddleOCR path: one request per PDF, page results with native-text reuse
 * where a page has a text layer.
 * @module dsh-knowledge/knowledge/ovis
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { ocrError } from './ocr-protocol.js'

export interface OvisInstall {
  python: string
  packageDir: string
  modelDir: string
}

export interface OvisPage {
  page: number
  text: string
}

export interface OvisResult {
  pages: OvisPage[]
  reviewPages: number[]
}

const CACHE_MS = 30_000
let cached: { at: number; install?: OvisInstall } | undefined

function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** Locate the managed install created by the previous plugin, if present. */
export function findOvisInstall(): OvisInstall | undefined {
  const now = Date.now()
  if (cached !== undefined && now - cached.at < CACHE_MS) return cached.install
  let install: OvisInstall | undefined
  const root = join(dshHome(), 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
  try {
    const releases = readdirSync(join(root, 'releases'))
    const modelIds = readdirSync(join(root, 'models'))
    const modelDir = modelIds
      .map(id => join(root, 'models', id))
      .find(dir => existsSync(join(dir, 'ovisocr3-installed.json')))
    if (modelDir !== undefined) {
      for (const id of releases) {
        const release = join(root, 'releases', id)
        const python = join(release, 'venv', 'bin', 'python')
        const packageDir = join(release, 'package')
        if (existsSync(python) && existsSync(join(packageDir, 'ovisocr3_pipeline'))) {
          install = { python, packageDir, modelDir }
          break
        }
      }
    }
  } catch {
    install = undefined
  }
  cached = { at: now, install }
  return install
}

/** Drop the 30 s discovery cache (tests that install a fixture mid-run). */
export function resetOvisInstallCache(): void {
  cached = undefined
}

export function isOvisAvailable(): boolean {
  return findOvisInstall() !== undefined
}

export function ovisInstallPath(): string | undefined {
  return findOvisInstall()?.modelDir
}

interface Pending {
  resolve: (value: OvisResult) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

class OvisWorker {
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<string, Pending>()
  private buffer = ''
  private nextId = 1
  private stderr = ''
  private queue: Promise<unknown> = Promise.resolve()
  /** Set once the child dies: a later write to its stdin would otherwise emit
   *  an unhandled 'error' event and could take down the host process. */
  private failed: Error | undefined

  constructor(private readonly install: OvisInstall) {
    this.child = spawn(install.python, ['-m', 'ovisocr3_pipeline', 'worker', '--model-dir', install.modelDir], {
      env: { ...process.env, PYTHONPATH: install.packageDir, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-4000) })
    this.child.stdin.on('error', (error: Error) => {
      this.failed ??= error
      this.failAll(error)
    })
    this.child.on('exit', () => {
      const error = new Error('OvisOCR3 worker exited')
      this.failed ??= error
      this.failAll(error)
    })
    this.child.on('error', (error) => {
      this.failed ??= error
      this.failAll(error)
    })
  }

  recognize(bytes: Uint8Array): Promise<OvisResult> {
    if (this.failed !== undefined) return Promise.reject(this.failed)
    const run = this.queue.then(() => this.request(bytes), () => this.request(bytes))
    this.queue = run.catch(() => undefined)
    return run
  }

  private request(bytes: Uint8Array): Promise<OvisResult> {
    // `recognize()` checked before this queued request ran: the child can die
    // while the previous request was still being prepared, and writing to the
    // closed stdin would then leave this promise pending until the 15-minute
    // timeout (the write error event can fire before the id is registered).
    if (this.failed !== undefined) return Promise.reject(this.failed)
    return new Promise((resolve, reject) => {
      void (async () => {
        const directory = await mkdtemp(join(tmpdir(), 'ovis-ocr-'))
        const input = join(directory, 'document.pdf')
        try {
          await writeFile(input, bytes)
        } catch (error) {
          void rm(directory, { recursive: true, force: true })
          reject(error instanceof Error ? error : new Error(String(error)))
          return
        }
        const cleanup = (): void => { void rm(directory, { recursive: true, force: true }) }
        // The child may have exited during the awaits above.
        if (this.failed !== undefined) {
          cleanup()
          reject(this.failed)
          return
        }
        const id = `ovis-${this.nextId++}`
        const timer = setTimeout(() => {
          this.pending.delete(id)
          this.child.kill('SIGKILL')
          cleanup()
          reject(new Error('OvisOCR3 timed out'))
        }, 15 * 60_000)
        timer.unref()
        this.pending.set(id, {
          resolve: (result) => { clearTimeout(timer); cleanup(); resolve(result) },
          reject: (error) => { clearTimeout(timer); cleanup(); reject(error) },
          timer,
        })
        try {
          // The callback (unlike a try/catch around write) surfaces an async
          // EPIPE/ERR_STREAM_DESTROYED and settles the request immediately.
          this.child.stdin.write(
            JSON.stringify({ version: 1, id, input, ocr_only: false, dpi: 200 }) + '\n',
            (error) => {
              if (error === null || error === undefined) return
              this.failed ??= error
              const pending = this.pending.get(id)
              if (pending === undefined) return
              this.pending.delete(id)
              pending.reject(error)
            },
          )
        } catch (error) {
          this.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)))
        }
      })().catch(reject)
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: { id?: string; status?: string; error?: { message?: string }; page_results?: Array<{ page?: number; text?: string }>; review_pages?: number[] }
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    const pending = message.id === undefined ? undefined : this.pending.get(message.id)
    if (pending === undefined) return
    this.pending.delete(message.id!)
    if (message.status === 'error') {
      pending.reject(new Error(message.error?.message ?? 'OvisOCR3 failed'))
      return
    }
    pending.resolve({
      pages: (message.page_results ?? [])
        .filter(row => typeof row.page === 'number' && row.page > 0)
        .map(row => ({ page: row.page!, text: String(row.text ?? '') })),
      reviewPages: message.review_pages ?? [],
    })
  }

  private failAll(error: Error): void {
    for (const [, pending] of this.pending) pending.reject(error)
    this.pending.clear()
  }

  dispose(): void {
    this.child.stdin.end()
    this.child.kill('SIGTERM')
  }
}

let worker: OvisWorker | undefined

export async function ovisOcrPdfText(bytes: Uint8Array): Promise<string> {
  const install = findOvisInstall()
  if (install === undefined) {
    throw ocrError('ocr_unavailable', 'OvisOCR3 is not installed for this Harness')
  }
  worker ??= new OvisWorker(install)
  try {
    const result = await worker.recognize(bytes)
    return result.pages.map(page => page.text.trim()).filter(Boolean).join('\n\n')
  } catch (error) {
    worker.dispose()
    worker = undefined
    throw ocrError('ocr_failed', error instanceof Error ? error.message : String(error))
  }
}

export function disposeOvis(): void {
  worker?.dispose()
  worker = undefined
}
