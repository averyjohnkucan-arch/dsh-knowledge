import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseOcrTsv, type OcrPage } from './citation-ocr.js'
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

interface RecognizedPage extends OvisPage {
  boxes?: OcrPage
}

// The text and coordinates must come from the same recognition pass. A
// second rasterization can change even a single letter in an exact quote.
async function readBoxes(path: string, signal?: AbortSignal): Promise<OcrPage | undefined> {
  if ((await stat(path)).size > 4 * 1024 * 1024) return
  const tsv = await readFile(path, { encoding: 'utf8', signal })
  const header = tsv.split(/\r?\n/, 2)[1]?.split('\t')
  if (header?.[0] !== '1') return
  const width = Number(header[8]), height = Number(header[9])
  if (!(width > 0 && height > 0)) return
  const page = parseOcrTsv(tsv, width, height)
  if (page.words.length && !page.truncated) return { ...page, languages: ['eng'] }
}

// A rotated single-column scan can lose an entire block during automatic
// segmentation. Accept a second layout only when it preserves most of the
// recognized words and adds substantial new content, not repeated noise.
function preferBlockLayout(automatic: string, block: string): boolean {
  const tokens = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu))
  const before = tokens(automatic), after = tokens(block)
  if (after.size < before.size + Math.max(4, before.size * 0.15)) return false
  let retained = 0
  for (const term of before) if (after.has(term)) retained++
  return retained >= before.size * 0.8
}

type Recognition = Pick<RecognizedPage, 'text' | 'boxes'>

/**
 * Tesseract's automatic layout (PSM 3) can read the header and footer of
 * a skewed bulletin while dropping the measurements between them. On a
 * short page, allow one extra single-block pass (PSM 6) on the same raster.
 * The 512-character threshold bounds the extra work to sparse readings.
 * Never combine text with another pass's coordinates or weaken quotation
 * checks. Preserve the original sparse-text fallback for empty pages.
 */
export async function recognizeLayout(
  read: (mode: '3' | '6' | '11') => Promise<Recognition>, signal?: AbortSignal,
): Promise<Recognition> {
  signal?.throwIfAborted()
  const first = await read('3')
  signal?.throwIfAborted()
  if (!first.text) return read('11')
  if (first.text.length >= 512) return first
  const block = await read('6').catch(() => undefined)
  signal?.throwIfAborted()
  return block && preferBlockLayout(first.text, block.text) ? block : first
}

/** Use one bounded raster at a time. An empty result must never advance
 * the original page map or certify a page we could not recognize. */
export async function cpuOcrPages(bytes: Uint8Array, count?: number, signal?: AbortSignal): Promise<RecognizedPage[]> {
  const release = await cpuSlots.acquire(1, signal)
  let dir: string | undefined
  try {
    const total = count ?? await (await import('./citation-pdf.js')).pdfPageCount(bytes, signal)
    if (!total) throw ocrError('ocr_incomplete', 'Cannot count PDF pages for CPU OCR')
    dir = await mkdtemp(join(tmpdir(), 'dsh-kb-ocr-'))
    const file = join(dir, 'input.pdf')
    await writeFile(file, bytes, { mode: 0o600, signal })
    const options = { cwd: dir, windowsHide: true, signal, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
      killSignal: 'SIGKILL' as const, env: { ...process.env, OMP_THREAD_LIMIT: '2' } }
    const pages: RecognizedPage[] = []
    // Bound optional geometry retained until publication. Larger files
    // still get full text and use idle/on-demand recognition for the rest.
    let remaining = 20_000
    for (let page = 1; page <= total; page++) {
      signal?.throwIfAborted()
      const raster = join(dir, String(page))
      await exec('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile',
        '-cropbox', '-scale-to', '2400', '-gray', '-png', file, raster], options)
      const capture = page <= 64 && remaining > 0
      const read = async (mode: string) => {
        await exec('tesseract', [raster + '.png', raster, '-l', 'eng', '--dpi', '220', '--psm', mode,
          '-c', 'tessedit_create_txt=1', ...(capture ? ['-c', 'tessedit_create_tsv=1'] : [])], options)
        if ((await stat(raster + '.txt')).size > options.maxBuffer) throw ocrError('ocr_failed', 'CPU OCR output too large')
        const text = (await readFile(raster + '.txt', { encoding: 'utf8', signal })).trim()
        const boxes = capture ? await readBoxes(raster + '.tsv', signal).catch(() => undefined) : undefined
        signal?.throwIfAborted()
        return { text, boxes }
      }
      const { text, boxes } = await recognizeLayout(read, signal)
      if (!text) throw ocrError('ocr_incomplete', `CPU OCR detected no text on page ${page}`)
      signal?.throwIfAborted()
      const recognized: RecognizedPage = { page, text, verifiedOcr: true }
      if (boxes && boxes.words.length <= remaining) {
        recognized.boxes = boxes
        remaining -= boxes.words.length
      }
      pages.push(recognized)
      for (const ext of ['.txt', '.tsv', '.png']) await rm(raster + ext, { force: true })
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
