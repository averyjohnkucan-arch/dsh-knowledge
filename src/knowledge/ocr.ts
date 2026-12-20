/**
 * Managed OvisOCR3 handles PDF recognition in a separate worker at 200 dpi.
 * An optional CPU path recognizes scans when GPU admission is unavailable.
 * @module dsh-knowledge/knowledge/ocr
 */

import { deflateSync } from 'node:zlib'
import { dirname } from 'node:path'
import { createRequire } from 'node:module'
import type { OcrPage } from './citation-ocr.js'
import { cpuOcrPages, ocrSettings, probeCpuOcrTools } from './ocr-fallback.js'
import { isOvisAvailable, ovisOcrPdfPages } from './ovis.js'
import { createPageToken, pageMarker } from './page-markers.js'
import { lineBreaks } from './line-breaks.mjs'
import { ocrError } from './ocr-protocol.js'

/** Cap on OCR work per PDF (Cherry refuses >300 pages; images are capped similarly). */
const MAX_OCR_PAGES = 100
const MAX_OCR_IMAGES = 200
/** One embedded image's pixel cap (~32MP; a single RGBA buffer beyond that is
 *  128MB+ and smells like a forged/corrupt dimension header). */
const MAX_IMAGE_PIXELS = 32_000_000
/** Total RGBA bytes collected per PDF (~512MB of decoded rasters). */
const MAX_TOTAL_RASTER_BYTES = 512 * 1024 * 1024
/** Conservative RGBA budget checked before allocating a mupdf pixmap. */
export const MAX_PAGE_RASTER_BYTES = 64 * 1024 * 1024
const MAX_RASTER_DIMENSION = 8192
export interface OcrModelStatus {
  status: 'idle' | 'downloading' | 'ready' | 'error'
  /** 0–100 aggregate download progress across languages. */
  progress: number
  message: string
}

// ── status / download management (settings panel) ────────────────────────────

export function getOcrModelStatus(): OcrModelStatus {
  if (isOvisAvailable()) return { status: 'ready', progress: 100, message: 'OvisOCR3 detected' }
  if (ocrSettings().ocrCpuFallback) {
    const tools = probeCpuOcrTools()
    if (tools.available) return { status: 'ready', progress: 100, message: 'CPU OCR ready (pdftoppm + tesseract)' }
    const missing = [!tools.pdftoppm && 'pdftoppm', !tools.tesseract && 'tesseract'].filter(Boolean).join(' and ')
    return { status: 'error', progress: 0, message: `CPU OCR enabled, but ${missing} not found on PATH` }
  }
  return { status: 'idle', progress: 0, message: '' }
}

/** Check whether the OvisOCR3 pipeline is available. */
export function isOcrReady(): boolean {
  return isOvisAvailable() || ocrSettings().ocrCpuFallback
}

/** Retired endpoint. Use the managed OvisOCR3 installer. Throws `ocr_managed`. */
export async function downloadOcrModels(): Promise<OcrModelStatus> {
  throw ocrError('ocr_managed', 'OCR is the managed OvisOCR3 pipeline; there is nothing to download here')
}

/** Retired endpoint. Remove OCR from the managed install. Throws `ocr_managed`. */
export async function removeOcrModels(): Promise<void> {
  throw ocrError('ocr_managed', 'OCR is the managed OvisOCR3 pipeline; remove it from its own install')
}

// ── recognition pipeline ─────────────────────────────────────────────────────

interface PdfImage {
  width: number
  height: number
  /** RGBA pixel data (normalized from whatever pdfjs decoded). */
  data: Uint8ClampedArray
}

/** Resolve pdfjs-dist's wasm directory (image decoders) for fake-worker mode. */
const pdfjsWasmUrl: string | undefined = (() => {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('pdfjs-dist/package.json')
    return `${dirname(pkg).replace(/\\/g, '/')}/wasm/`
  } catch {
    return undefined
  }
})()

/** pdfjs-dist's cmaps directory: CID-keyed CJK fonts (SimSun/NSimSun/KaiTi…)
 *  map glyph ids to characters through these — without it pdfjs warns
 *  'cMapUrl/cMapPacked missing' and CJK text extraction silently degrades. */
const pdfjsCMapUrl: string | undefined = (() => {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('pdfjs-dist/package.json')
    return `${dirname(pkg).replace(/\\/g, '/')}/cmaps/`
  } catch {
    return undefined
  }
})()

/**
 * Page renderer — mupdf (Artifex' WASM build). pdfjs's CanvasGraphics
 * rendering onto @napi-rs/canvas crashes the process (native incompatibility
 * with the 2d context), so page rendering uses mupdf instead: pure WASM, no
 * native code, renders vector-only pages (subsetted-font PDFs) just as well
 * as scanned rasters. pdfjs remains only for embedded-raster extraction
 * (the no-renderer fallback).
 */
interface MupdfPixmap { asPNG(): Uint8Array; destroy(): void }
interface MupdfPage {
  getBounds(): number[]
  toPixmap(matrix: unknown, colorspace: unknown, alpha: boolean): MupdfPixmap
  destroy(): void
}
interface MupdfModule {
  Document: {
    openDocument(data: Uint8Array, magic: string): {
      countPages(): number
      loadPage(index: number): MupdfPage
      destroy(): void
    }
  }
  Matrix: { scale(x: number, y: number): unknown }
  ColorSpace: { DeviceRGB: unknown }
}

/** Small PDF pages retain 216dpi; large pixel-sized scans stay at 1x when safe. */
export function ocrRenderScale(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw ocrError('ocr_incomplete', 'OCR page dimensions are invalid')
  }
  const area = width * height
  if (!Number.isFinite(area) || area <= 0) throw ocrError('ocr_incomplete', 'OCR page dimensions are out of range')
  const preferred = area * 9 * 4 <= MAX_PAGE_RASTER_BYTES ? 3 : 1
  return Math.min(preferred, Math.sqrt(MAX_PAGE_RASTER_BYTES / (4 * area)) * 0.999,
    MAX_RASTER_DIMENSION / width, MAX_RASTER_DIMENSION / height)
}

let mupdfModule: MupdfModule | null | undefined
async function loadMupdf(): Promise<MupdfModule | null> {
  if (mupdfModule !== undefined) return mupdfModule
  try {
    mupdfModule = (await import('mupdf')) as unknown as MupdfModule
  } catch {
    mupdfModule = null
  }
  return mupdfModule
}

/** Standalone full-page PNG renderer for diagnostics and tests. Returns null when unavailable. */
export async function renderPdfPages(bytes: Uint8Array, maxPages: number): Promise<Array<{ page: number; png: Buffer }> | null> {
  const mupdf = await loadMupdf()
  if (mupdf === null) return null
  let document: ReturnType<MupdfModule['Document']['openDocument']> | null = null
  try {
    document = mupdf.Document.openDocument(Uint8Array.from(bytes), 'application/pdf')
    const out: Array<{ page: number; png: Buffer }> = []
    const pageCount = document.countPages()
    if (pageCount > maxPages) throw ocrError('ocr_incomplete', `OCR page limit exceeded (${pageCount} pages, limit ${maxPages}); split the PDF or use MinerU`)
    let totalBytes = 0
    for (let index = 0; index < pageCount; index += 1) {
      // NO yield here, deliberately. mupdf's render is synchronous WASM and this
      // runs in the host process, so a long document does block the event loop —
      // but yielding between pages was measured to CRASH the process: with a
      // `setImmediate` yield, 2 of 6 runs of tests/ocr.spec.ts died with an
      // access violation (0xC0000005); with the yield removed, 6 of 6 passed,
      // twice. Correcting the stall means moving the render into the OCR worker
      // thread (where mupdf state is per-thread), not interleaving it here; that
      // is recorded as a deferred item. The byte budget below at least bounds
      // how much work one pass can do.
      let page: MupdfPage | null = null
      try {
        page = document.loadPage(index)
        const bounds = page.getBounds()
        let scale = ocrRenderScale(bounds[2] - bounds[0], bounds[3] - bounds[1])
        let png: Buffer | undefined
        for (let attempt = 0; attempt < 4; attempt += 1) {
          let pixmap: MupdfPixmap | undefined
          try {
            pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false)
            png = Buffer.from(pixmap.asPNG())
            break
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (attempt === 3 || !/malloc|memory|allocat/i.test(message)) throw error
            scale /= 2
            console.warn(`[dsh-knowledge] page ${index + 1} raster allocation failed; retrying at ${scale}x`)
          } finally {
            // page.destroy() does not release its pixmap. Keep only the copied
            // PNG and free the large WASM raster before rendering another page.
            pixmap?.destroy()
          }
        }
        if (png === undefined || png.length === 0) throw new Error('empty page raster')
        if (totalBytes + png.length > MAX_TOTAL_RASTER_BYTES) {
          throw new Error(`raster byte budget exceeded after ${out.length}/${pageCount} pages; split the PDF or use MinerU`)
        }
        out.push({ page: index + 1, png })
        totalBytes += png.length
      } catch (error) {
        throw ocrError('ocr_incomplete', `OCR page ${index + 1}/${pageCount} render failed: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        // Always release the page back to the WASM heap, even when rendering
        // threw (a malformed page would otherwise accumulate until the
        // document is destroyed, inflating WASM memory).
        page?.destroy()
      }
    }
    return out
  } catch (error) {
    // Once a renderer opened the PDF, a missing page must fail the import.
    // Only an unavailable renderer/document-open failure may use extraction.
    if (document !== null) throw error
    console.warn(`[dsh-knowledge] mupdf render failed, falling back to embedded rasters: ${error instanceof Error ? error.message : String(error)}`)
    return null
  } finally {
    document?.destroy()
  }
}

/** Retained for callers; the managed Ovis worker owns OCR lifecycle now. */
export async function disposeOcrWorker(): Promise<void> {
  // OCR now runs in the managed Ovis worker; the legacy child process is gone.
}

/**
 * Extract every embedded raster on each PDF page via pdfjs (no canvas
 * rendering — scanned pages are embedded images), normalize to RGBA.
 * Exported for tests (the decoded shape drives normalizeRgba's branches).
 */
export async function extractPdfImages(bytes: Uint8Array, signal?: AbortSignal): Promise<Array<PdfImage & { page: number }>> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
    getDocument(input: Record<string, unknown>): {
      promise: Promise<{ numPages: number; getPage(n: number): Promise<unknown> }>
      destroy(): Promise<void>
    }
    OPS: { paintImageXObject: number }
  }
  const loadingTask = pdfjs.getDocument({
    // pdfjs 6 rejects Buffer-typed input — always hand it a plain Uint8Array.
    data: Uint8Array.from(bytes),
    disableWorker: true,
    isEvalSupported: false,
    useSystemFonts: true,
    // Fake-worker mode cannot derive the image-decoder wasm path by itself on
    // some hosts — point it at pdfjs-dist/wasm explicitly (trailing slash).
    ...(pdfjsWasmUrl !== undefined ? { wasmUrl: pdfjsWasmUrl } : {}),
    // CID-font cmaps for CJK PDFs (SimSun etc.) — see pdfjsCMapUrl above.
    ...(pdfjsCMapUrl !== undefined ? { cMapUrl: pdfjsCMapUrl, cMapPacked: true } : {}),
  })
  try {
    const doc = await loadingTask.promise as { numPages: number; getPage(n: number): Promise<unknown> }
    const out: Array<PdfImage & { page: number }> = []
    if (doc.numPages > MAX_OCR_PAGES) throw ocrError('ocr_incomplete', `OCR page limit exceeded (${doc.numPages} pages); split the PDF or use MinerU`)
    const pageCount = doc.numPages
    let totalRasterBytes = 0
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      signal?.throwIfAborted()
      const page = await doc.getPage(pageNumber) as {
        getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>
        objs: {
          has(name: string): boolean
          get(name: string): { width: number; height: number; data: Uint8ClampedArray | Uint8Array } | null
        }
      }
      const ops = await page.getOperatorList()
      for (let i = 0; i < ops.fnArray.length; i += 1) {
        signal?.throwIfAborted()
        if (ops.fnArray[i] !== pdfjs.OPS.paintImageXObject) continue
        if (out.length >= MAX_OCR_IMAGES) throw ocrError('ocr_incomplete', `OCR image limit exceeded at page ${pageNumber}; split the PDF or use MinerU`)
        const name = ops.argsArray[i][0] as string
        // pdfjs decodes images asynchronously; objs.get() throws until the
        // decode lands. Poll has() with a timeout; a failed decode (e.g.
        // unsupported codec) fails the import rather than losing that image.
        const image = await waitForImage(page, name, 5000, signal)
        if (image === null || image.width <= 0 || image.height <= 0 || !image.data) {
          throw ocrError('ocr_incomplete', `OCR image decoding failed at page ${pageNumber}`)
        }
        // Memory guard: a single forged/oversized dimension header must not
        // allocate a huge RGBA buffer (RangeError) or OOM the process, and
        // the cumulative raster bytes stay bounded across the whole PDF.
        const pixels = image.width * image.height
        if (pixels > MAX_IMAGE_PIXELS) throw ocrError('ocr_incomplete', `OCR image at page ${pageNumber} exceeds the pixel budget`)
        const bytes = pixels * 4
        if (totalRasterBytes + bytes > MAX_TOTAL_RASTER_BYTES) throw ocrError('ocr_incomplete', `OCR raster budget exceeded at page ${pageNumber}; split the PDF or use MinerU`)
        totalRasterBytes += bytes
        out.push({ width: image.width, height: image.height, data: normalizeRgba(image), page: pageNumber })
      }
    }
    return out
  } finally {
    await loadingTask.destroy().catch(() => {})
  }
}

/** Wait for a pdfjs image object to finish decoding (has() poll + timeout). */
async function waitForImage(
  page: { objs: { has(name: string): boolean; get(name: string): { width: number; height: number; data: Uint8ClampedArray | Uint8Array } | null } },
  name: string,
  timeoutMs: number, signal?: AbortSignal,
): Promise<{ width: number; height: number; data: Uint8ClampedArray | Uint8Array } | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (page.objs.has(name)) {
      const resolved = page.objs.get(name)
      if (resolved !== null) return resolved
    }
    signal?.throwIfAborted()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return null
}

/** Normalize pdfjs-decoded pixel data (RGBA / RGB / single-channel gray / 1-bit) to RGBA. */
export function normalizeRgba(image: { width: number; height: number; kind?: number; data: Uint8ClampedArray | Uint8Array }): Uint8ClampedArray {
  const { width, height, data } = image
  const expected = width * height
  // Defense in depth: a forged dimension header must not allocate an
  // unbounded buffer here (extractPdfImages already filters, but this
  // function is exported and stands alone).
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || expected > MAX_IMAGE_PIXELS || expected * 4 > 0xffffffff) {
    throw new Error(`image dimensions out of range: ${width}×${height}`)
  }
  // PDF.js ImageKind.GRAYSCALE_1BPP is 1. At width one, length
  // alone cannot distinguish it from single-channel grayscale.
  const packed = image.kind === 1 || data.length < expected
  if (packed && data.length !== Math.ceil(width / 8) * height) throw new Error('Invalid packed bitmap length')
  if (data.length >= expected * 4) {
    // pdfjs decodes to RGBA; ensure the alpha channel is opaque (it usually is).
    const rgba = new Uint8ClampedArray(expected * 4)
    rgba.set(data.subarray(0, expected * 4))
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255
    return rgba
  }
  if (data.length >= expected * 3) {
    // 8-bit RGB (pdfjs also decodes 8-bit grayscale as 3 channels).
    const rgba = new Uint8ClampedArray(expected * 4)
    for (let i = 0; i < expected; i += 1) {
      rgba[i * 4] = data[i * 3]
      rgba[i * 4 + 1] = data[i * 3 + 1]
      rgba[i * 4 + 2] = data[i * 3 + 2]
      rgba[i * 4 + 3] = 255
    }
    return rgba
  }
  if (!packed && data.length >= expected) {
    // Single-channel 8-bit grayscale — one byte per pixel.
    const rgba = new Uint8ClampedArray(expected * 4)
    for (let i = 0; i < expected; i += 1) {
      const v = data[i] ?? 0
      rgba[i * 4] = v
      rgba[i * 4 + 1] = v
      rgba[i * 4 + 2] = v
      rgba[i * 4 + 3] = 255
    }
    return rgba
  }
  // Each 1-bit row starts at a byte boundary. Ignore the low padding
  // bits at its right edge, even when the next pixel is a different color.
  const stride = Math.ceil(width / 8)
  const rgba = new Uint8ClampedArray(expected * 4)
  let offset = 0
  for (let y = 0; y < height; y++) {
    const row = y * stride
    for (let x = 0; x < width; x++) {
      const v = data[row + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0
      rgba[offset++] = v
      rgba[offset++] = v
      rgba[offset++] = v
      rgba[offset++] = 255
    }
  }
  return rgba
}

/** Encode RGBA pixels as PNG using only node:zlib (no canvas/native deps). */
export function rgbaToPng(width: number, height: number, rgba: Uint8ClampedArray): Buffer {
  const rowBytes = 1 + width * 4
  const raw = Buffer.alloc(height * rowBytes)
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0 // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * rowBytes + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

let crcTable: Uint32Array | null = null

function crc32(buffer: Buffer): number {
  crcTable ??= (() => {
    const table = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c >>> 0
    }
    return table
  })()
  let crc = 0xffffffff
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Match each native line at most once. A scanned body can separate a
 * selectable header and footer even when OCR already captured both. */
function mergeScanText(recognized: string, native: string): string {
  const key = (text: string) => text.trim().replace(/\s+/gu, ' ')
  // The worker may reflow a single continuous text layer.
  if ((' ' + key(recognized) + ' ').includes(' ' + key(native) + ' ')) return recognized
  const lines = recognized.split(lineBreaks)
  const positions = new Map<string, number[]>()
  for (let i = lines.length - 1; i >= 0; i--) {
    const value = key(lines[i]!).replace(/^#{1,6} /, '')
    const offsets = positions.get(value) ?? []
    offsets.push(i)
    positions.set(value, offsets)
  }

  // Place missing headers before the scan, intervening text before its
  // next known line and unanchored text (usually a footer) after the scan.
  const merged: string[] = []
  let cursor = 0
  let pending: string[] = []
  for (const line of native.split(lineBreaks)) {
    const value = key(line)
    if (!value) continue
    const match = positions.get(value)?.pop()
    if (match === undefined) { pending.push(line); continue }
    if (match < cursor) continue
    const insert = cursor === 0 ? 0 : match
    while (cursor < insert) merged.push(lines[cursor++]!)
    for (const missing of pending) merged.push(missing)
    pending = []
    while (cursor <= match) merged.push(lines[cursor++]!)
  }
  return merged.concat(lines.slice(cursor), pending).join('\n')
}

function avgLineLen(text: string): number {
  const lines = text.split(lineBreaks).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return 0
  return lines.reduce((sum, line) => sum + line.length, 0) / lines.length
}

function shouldReplaceNativeRepair(original: string, recognized: string): boolean {
  const before = original.trim()
  const after = recognized.trim()
  if (!after) return false
  if (!before) return true
  if (before.includes('\uFFFD')) return true
  if (before.includes('\n') && avgLineLen(before) < 5) {
    const compactBefore = before.replace(/\s+/g, '').length
    const compactAfter = after.replace(/\s+/g, '').length
    return avgLineLen(after) > avgLineLen(before) && compactAfter >= compactBefore * 0.6
  }
  // Never overwrite a clean single-token native word (e.g. "GAMMA") with a
  // single-token OCR misread ("GANIMA", "4"). Accept longer multi-word repairs.
  return /\s/.test(after) && after.length > before.length
}

/** Run OvisOCR3 on the full PDF or on a prepared subset of scanned pages.
 * Merge recognized text in source order and reject incomplete page coverage. */
export async function ocrPdfText(
  bytes: Uint8Array, signal?: AbortSignal, native?: readonly { text: string; scan: boolean }[],
  scannedSubset?: Uint8Array, options: { repair?: boolean; pageCount?: number; words?: Map<number, OcrPage> } = {},
): Promise<string> {
  const indices = native?.flatMap((page, i) => page.scan ? [i] : []) ?? []
  const required = new Set(indices.map((page, i) => (scannedSubset ? i : page) + 1))
  // Without a trusted native page map every page needs OCR evidence.
  const force = !!scannedSubset || !native?.length || indices.length === native.length
  const skipPages = !scannedSubset && options.repair && native?.length
    ? new Set(native.flatMap((page, i) => !page.scan && !page.text.trim() ? [i + 1] : []))
    : undefined
  const input = scannedSubset ?? bytes
  const recognized = new Map<number, OcrPage>()
  let pages = await ovisOcrPdfPages(input, signal, required, force).catch(async error => {
    signal?.throwIfAborted()
    if (!ocrSettings().ocrCpuFallback || !['ocr_unavailable', 'ocr_gpu_busy'].includes(error?.code)) throw error
    const count = scannedSubset ? indices.length : native?.length ?? options.pageCount
    const cpu = force && !skipPages?.size
      ? await cpuOcrPages(input, count, signal)
      : await cpuOcrPages(input, count, signal, { required, force, skipPages })
    for (const { page, boxes } of cpu) {
      const index = scannedSubset ? indices[page - 1] : page - 1
      if (boxes && index !== undefined) recognized.set(index, boxes)
    }
    return cpu
  })
  if (scannedSubset && native) {
    if (pages.length !== indices.length) throw ocrError('ocr_incomplete', 'OCR response does not cover every scanned page')
    let scan = 0
    pages = native.map((original, i) => ({ page: i + 1, text: original.scan ? pages[scan++]!.text : original.text }))
  }
  signal?.throwIfAborted()
  const expected = options.pageCount ?? native?.length ?? await (await import('./citation-pdf.js')).pdfPageCount(bytes, signal)
  if (!expected || pages.length !== expected || pages.some(({ page }, i) => page !== i + 1)) {
    throw ocrError('ocr_incomplete', 'OCR response does not cover the source PDF')
  }
  const token = createPageToken()
  const output = pages.map(({ page, text, verifiedOcr }, i) => {
    const original = native?.[i]
    if (original?.scan && !text.trim()) throw ocrError('ocr_incomplete', 'Missing scan text')
    // Preserve native prose. When a scan also has a sparse text layer, keep
    // its footer if it was absent from the recognized text.
    if (original?.text) {
      if (!original.scan) {
        // A legacy or native-only reply cannot certify a repair, and an
        // unfragmented native line should not be overwritten by OCR noise.
        if (!options.repair || !verifiedOcr || !shouldReplaceNativeRepair(original.text, text)) text = original.text
      } else text = mergeScanText(text, original.text)
    }
    return text.trim() ? `${pageMarker(page, token)}\n${text}` : ''
  })
  // Publish only after validating coverage and remapping the scan subset.
  for (const [index, boxes] of recognized) options.words?.set(index, boxes)
  return output.filter(Boolean).join('\n\n')
}
