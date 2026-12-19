import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { nativeState } from './native-scope.js'
import { ocrError } from './ocr-protocol.js'
import type { OvisPage } from './ovis.js'
import { Capacity } from './shared-work.js'

class OcrSettings {
  ocrCpuFallback = false
  ocrMinFreeGpuMiB = 4096
}

export function ocrSettings(): OcrSettings {
  return nativeState(OcrSettings)
}

export function ocrMinFreeGpuMiB(): number {
  const raw = process.env.DSH_KNOWLEDGE_OCR_MIN_FREE_GPU_MIB ?? process.env.DSH_KNOWLEDGE_OCR_MIN_FREE_MIB
  const value = raw?.trim() ? Number(raw) : NaN
  return Number.isSafeInteger(value) && value >= 0 ? value : ocrSettings().ocrMinFreeGpuMiB
}

const exec = promisify(execFile)
const cpuSlots = new Capacity(2)

/** Use one bounded raster at a time. An empty result must never advance
 * the original page map or certify a page we could not recognize. */
export async function cpuOcrPages(bytes: Uint8Array, count?: number, signal?: AbortSignal): Promise<OvisPage[]> {
  const release = await cpuSlots.acquire(1, signal)
  let dir: string | undefined
  try {
    const total = count ?? await (await import('./citation-pdf.js')).pdfPageCount(bytes, signal)
    if (!total) throw ocrError('ocr_incomplete', 'Cannot count PDF pages for CPU OCR')
    dir = await mkdtemp(join(tmpdir(), 'dsh-kb-ocr-'))
    const file = join(dir, 'input.pdf'), raster = join(dir, 'page')
    await writeFile(file, bytes, { mode: 0o600, signal })
    const options = { cwd: dir, windowsHide: true, signal, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
      killSignal: 'SIGKILL' as const, env: { ...process.env, OMP_THREAD_LIMIT: '2' } }
    const pages: OvisPage[] = []
    for (let page = 1; page <= total; page++) {
      signal?.throwIfAborted()
      await exec('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile',
        '-scale-to', '2400', '-gray', '-png', file, raster], options)
      const read = async (mode: string) => (await exec('tesseract',
        [raster + '.png', 'stdout', '--dpi', '220', '--psm', mode], options)).stdout.trim()
      const text = await read('3') || await read('11')
      if (!text) throw ocrError('ocr_incomplete', `CPU OCR detected no text on page ${page}`)
      pages.push({ page, text, verifiedOcr: true })
    }
    return pages
  } catch (error) {
    signal?.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw ocrError('ocr_unavailable', 'CPU OCR requires pdftoppm and tesseract on PATH')
    }
    if ((error as NodeJS.ErrnoException).code === 'ocr_incomplete') throw error
    throw ocrError('ocr_failed', 'CPU OCR could not render or read the PDF. Check Poppler and the Tesseract language data.')
  } finally {
    try { if (dir) await rm(dir, { recursive: true, force: true }) }
    finally { release() }
  }
}
