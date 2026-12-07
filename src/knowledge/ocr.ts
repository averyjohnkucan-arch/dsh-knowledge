/**
 * OCR engine for scanned pages. Two providers:
 * - `tesseract`: tesseract.js in-process (WASM), weights cached on disk.
 * - `external`: POST { image: base64, language } to an operator-provided
 *   endpoint returning { text }.
 * The engine is lazy, keyed by language, and disposed after an idle period so
 * a long-idle Harness does not keep OCR workers resident.
 * @module dsh-knowledge/knowledge/ocr
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface PdfPageText {
  page: number
  text: string
}

export interface PdfOcrResult {
  pages: PdfPageText[]
  ocrPages: number
  warnings: string[]
  complete: boolean
}

export interface OcrEngine {
  recognize(image: Uint8Array, language: string): Promise<string>
  /** Whole-document OCR, when the engine provides a better path than per-page images. */
  recognizePdf?(pdf: Uint8Array): Promise<PdfOcrResult>
  dispose(): Promise<void>
}

interface TesseractWorkerLike {
  recognize(image: Uint8Array | Buffer): Promise<{ data: { text: string } }>
  terminate(): Promise<unknown>
}

const IDLE_MS = 5 * 60_000

export class TesseractOcr implements OcrEngine {
  private worker: Promise<TesseractWorkerLike> | undefined
  private language = ''
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly cacheDir: string) {}

  private async getWorker(language: string): Promise<TesseractWorkerLike> {
    if (this.worker && this.language === language) return this.worker
    await this.dispose()
    this.language = language
    this.worker = (async () => {
      await mkdir(join(this.cacheDir, 'tesseract'), { recursive: true })
      const { createWorker } = await import('tesseract.js')
      return createWorker(language, 1, {
        cachePath: join(this.cacheDir, 'tesseract'),
        logger: () => undefined,
      }) as Promise<TesseractWorkerLike>
    })()
    return this.worker
  }

  async recognize(image: Uint8Array, language: string): Promise<string> {
    const worker = await this.getWorker(language)
    const result = await worker.recognize(Buffer.from(image))
    this.arm()
    return result.data.text
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.dispose(), IDLE_MS)
    this.timer.unref()
  }

  async dispose(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const worker = this.worker
    this.worker = undefined
    if (worker) {
      try {
        await (await worker).terminate()
      } catch {
        // A crashed worker is already gone.
      }
    }
  }
}

export class ExternalOcr implements OcrEngine {
  constructor(
    private readonly endpoint: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async recognize(image: Uint8Array, language: string): Promise<string> {
    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ image: Buffer.from(image).toString('base64'), language }),
    })
    if (!response.ok) throw new Error(`OCR endpoint answered ${response.status}`)
    const body = (await response.json()) as { text?: unknown }
    if (typeof body.text !== 'string') throw new Error('OCR endpoint returned no text')
    return body.text
  }

  async dispose(): Promise<void> {
    // Stateless HTTP.
  }
}

export class DisabledOcr implements OcrEngine {
  async recognize(): Promise<string> {
    return ''
  }

  async dispose(): Promise<void> {}
}

export interface OvisOptions {
  python: string
  packageDir: string
  modelDir: string
  timeoutMs: number
  dpi: number
  /** Model load budget before the first page; the rest of the queue waits. */
  startupTimeoutMs?: number
}

/**
 * The tuned OvisOCR3 pipeline (`ovisocr3_pipeline worker`), spoken to over
 * newline-delimited JSON. The worker loads its model once and serves requests
 * in order; the first document pays the model startup cost.
 */
export class OvisOcr implements OcrEngine {
  private child: ChildProcessWithoutNullStreams | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private buffer = ''
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private nextId = 1
  private stderr = ''
  private started = false

  constructor(private readonly options: OvisOptions) {}

  async recognize(): Promise<string> {
    throw new Error('The OvisOCR3 pipeline reads PDFs; images use the tesseract path')
  }

  async recognizePdf(pdf: Uint8Array): Promise<PdfOcrResult> {
    return this.serialize(async () => {
      const directory = await mkdtemp(join(tmpdir(), 'kb2-ovis-'))
      const input = join(directory, 'document.pdf')
      try {
        await writeFile(input, pdf)
        const response = await this.request(input) as {
          status?: string
          review_pages?: number[]
          page_results?: Array<{ page?: number; text?: string; method?: string }>
          error?: { message?: string }
        }
        if (response.status === 'error') throw new Error(response.error?.message ?? 'OvisOCR3 failed')
        const pages = (response.page_results ?? [])
          .filter(row => typeof row.page === 'number' && row.page > 0)
          .map(row => ({ page: row.page!, text: String(row.text ?? '') }))
        if (!pages.length) throw new Error('OvisOCR3 returned no pages')
        const ocrPages = (response.page_results ?? []).filter(row => row.method && row.method !== 'native_pdf').length
        const warnings = (response.review_pages ?? []).length
          ? [`OvisOCR3 flagged pages ${response.review_pages!.join(', ')} for review.`]
          : []
        return { pages, ocrPages, warnings, complete: response.status !== 'partial' }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child
    const child = spawn(this.options.python, ['-m', 'ovisocr3_pipeline', 'worker', '--model-dir', this.options.modelDir], {
      env: { ...process.env, PYTHONPATH: this.options.packageDir, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    child.on('exit', () => {
      this.child = undefined
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`OvisOCR3 worker exited${this.stderr ? `: ${this.stderr.slice(-400)}` : ''}`))
        this.pending.delete(id)
      }
    })
    child.on('error', (error) => {
      this.child = undefined
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(error)
        this.pending.delete(id)
      }
    })
    return child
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
    let message: { id?: string } & Record<string, unknown>
    try {
      message = JSON.parse(line)
    } catch {
      return // Worker diagnostics on stdout are ignored.
    }
    const id = message.id
    if (!id) return
    const entry = this.pending.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(id)
    entry.resolve(message)
  }

  private request(input: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const worker = this.ensureWorker()
      const id = `kb2-${this.nextId++}`
      const budget = this.started ? this.options.timeoutMs : (this.options.startupTimeoutMs ?? this.options.timeoutMs)
      this.started = true
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.child?.kill('SIGKILL')
        this.child = undefined
        this.started = false
        reject(new Error(`OvisOCR3 timed out after ${Math.round(budget / 1000)}s`))
      }, budget)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      worker.stdin.write(JSON.stringify({ version: 1, id, input, ocr_only: false, dpi: this.options.dpi }) + '\n')
    })
  }

  async dispose(): Promise<void> {
    const child = this.child
    this.child = undefined
    if (child) {
      child.stdin.end()
      child.kill('SIGTERM')
    }
  }
}

/** Locate the managed OvisOCR3 install (package + venv + verified model). */
export async function discoverOvis(dshHomeDir: string): Promise<OvisOptions | undefined> {
  const root = join(dshHomeDir, 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
  const releases = join(root, 'releases')
  const models = join(root, 'models')
  try {
    const releaseIds = await readdir(releases)
    const modelIds = await readdir(models)
    const modelDir = modelIds
      .map(id => join(models, id))
      .find(dir => existsSync(join(dir, 'ovisocr3-installed.json')))
    if (!modelDir) return undefined
    for (const id of releaseIds) {
      const release = join(releases, id)
      const python = join(release, 'venv', 'bin', 'python')
      const packageDir = join(release, 'package')
      if (existsSync(python) && existsSync(join(packageDir, 'ovisocr3_pipeline'))) {
        return { python, packageDir, modelDir, timeoutMs: 900_000, dpi: 200 }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

export interface OvisFallbackOptions {
  primary: OcrEngine & { recognizePdf(pdf: Uint8Array): Promise<PdfOcrResult> }
  fallback: OcrEngine
  /** How long to skip the primary after a failure (GPU busy, driver reset...). */
  cooldownMs: number
  /** Skip the primary while the GPU has less free memory than this. */
  minFreeMiB: number
}

/** Runs OvisOCR3 when the NVIDIA GPU can take it, otherwise degrades to the
 *  fallback engine (tesseract or an external OCR endpoint) — per document. */
export class OvisFallbackOcr implements OcrEngine {
  private downUntil = 0

  constructor(private readonly options: OvisFallbackOptions) {}

  async recognizePdf(pdf: Uint8Array): Promise<PdfOcrResult> {
    if (Date.now() < this.downUntil) {
      throw new Error('OvisOCR3 is cooling down after a GPU failure')
    }
    if (this.options.minFreeMiB > 0) {
      const free = await gpuFreeMiB()
      if (free !== undefined && free < this.options.minFreeMiB) {
        this.downUntil = Date.now() + this.options.cooldownMs
        throw new Error(`GPU busy: ${free} MiB free`)
      }
    }
    try {
      return await this.options.primary.recognizePdf(pdf)
    } catch (error) {
      this.downUntil = Date.now() + this.options.cooldownMs
      throw error
    }
  }

  recognize(image: Uint8Array, language: string): Promise<string> {
    return this.options.fallback.recognize(image, language)
  }

  async dispose(): Promise<void> {
    await this.options.primary.dispose()
    await this.options.fallback.dispose()
  }
}

/** Free NVIDIA memory, or undefined when nvidia-smi is unavailable. */
function gpuFreeMiB(): Promise<number | undefined> {
  return new Promise(resolve => {
    execFile('nvidia-smi', ['--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'], { timeout: 4000 }, (error, stdout) => {
      if (error) return resolve(undefined)
      const [total, used] = String(stdout).trim().split(/\s*,\s*/).map(Number)
      resolve(Number.isFinite(total) && Number.isFinite(used) ? Math.max(0, total - used) : undefined)
    })
  })
}
