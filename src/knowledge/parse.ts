/**
 * Document parsing: everything becomes Markdown before it reaches the chunker.
 *
 * Text-layer PDFs keep their per-page text; pages with little or no text are
 * rasterized (mupdf) and OCR'd. Office formats are converted to Markdown
 * (mammoth/turndown for docx/html, jszip XML walks for pptx/xlsx/epub).
 * Page boundaries are preserved as `<!-- page: N -->` markers so chunks and
 * citations can point at the page they came from.
 * @module dsh-knowledge/knowledge/parse
 */

import { extname } from 'node:path'
import type { OcrEngine } from './ocr.js'

export interface ParsedDocument {
  markdown: string
  pages: number
  /** Pages that needed OCR (0 when the text layer was complete). */
  ocrPages: number
  warnings: string[]
}

export interface ParseOptions {
  ocr: OcrEngine
  ocrEnabled: boolean
  ocrLanguage: string
  ocrMinTextChars: number
}

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.mdx', '.csv', '.json', '.jsonl', '.yaml', '.yml', '.log', '.xml', '.rst', '.ini', '.toml'])
const OFFICE_EXTENSIONS = new Set(['.docx', '.pptx', '.xlsx', '.xls', '.epub'])
const HTML_EXTENSIONS = new Set(['.html', '.htm'])

export function extensionOf(name: string): string {
  return extname(name).toLowerCase()
}

export function isSupported(name: string): boolean {
  const ext = extensionOf(name)
  return ext === '.pdf' || ext === '.doc' || TEXT_EXTENSIONS.has(ext) || OFFICE_EXTENSIONS.has(ext) || HTML_EXTENSIONS.has(ext)
}

export function mimeFor(name: string): string {
  const ext = extensionOf(name)
  if (ext === '.pdf') return 'application/pdf'
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (ext === '.pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  if (ext === '.xlsx' || ext === '.xls') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (ext === '.epub') return 'application/epub+zip'
  if (HTML_EXTENSIONS.has(ext)) return 'text/html'
  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') return 'text/markdown'
  if (ext === '.csv') return 'text/csv'
  if (ext === '.json' || ext === '.jsonl') return 'application/json'
  if (ext === '.txt' || ext === '.rst' || ext === '.log') return 'text/plain'
  return 'application/octet-stream'
}

/** Parse one file. Throws with a user-facing message on unsupported/failed input. */
export async function parseFile(name: string, buffer: Uint8Array, options: ParseOptions): Promise<ParsedDocument> {
  const ext = extensionOf(name)
  if (ext === '.pdf') return parsePdf(buffer, options)
  if (ext === '.docx') return parseDocx(buffer)
  if (ext === '.doc') return parseLegacyDoc(buffer)
  if (ext === '.pptx') return parsePptx(buffer)
  if (ext === '.xlsx' || ext === '.xls') return parseXlsx(buffer)
  if (ext === '.epub') return parseEpub(buffer)
  if (HTML_EXTENSIONS.has(ext)) return parseHtml(buffer)
  if (TEXT_EXTENSIONS.has(ext)) return parseText(buffer)
  throw new Error(`Unsupported file type: ${ext || '(none)'}`)
}

function decodeUtf8(buffer: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer)
}

function normalizeMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd() + '\n'
}

function parseText(buffer: Uint8Array): ParsedDocument {
  return { markdown: normalizeMarkdown(decodeUtf8(buffer)), pages: 1, ocrPages: 0, warnings: [] }
}

async function turndown(html: string): Promise<string> {
  const { default: TurndownService } = await import('turndown')
  const service = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' })
  return service.turndown(html)
}

async function parseHtml(buffer: Uint8Array): Promise<ParsedDocument> {
  const html = decodeUtf8(buffer)
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
  return { markdown: normalizeMarkdown(await turndown(cleaned)), pages: 1, ocrPages: 0, warnings: [] }
}

async function parseDocx(buffer: Uint8Array): Promise<ParsedDocument> {
  const { default: mammoth } = await import('mammoth')
  const result = await mammoth.convertToHtml({ buffer: Buffer.from(buffer) })
  const markdown = normalizeMarkdown(await turndown(result.value))
  return {
    markdown,
    pages: 1,
    ocrPages: 0,
    warnings: result.messages.filter(message => message.type === 'warning').slice(0, 20).map(message => message.message),
  }
}

async function parseLegacyDoc(buffer: Uint8Array): Promise<ParsedDocument> {
  // Legacy .doc has no maintained pure-JS parser. Extract printable runs and
  // let the chunker work on what is recoverable; callers are told to convert.
  const text = decodeUtf8(buffer).replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]+/g, ' ')
  return {
    markdown: normalizeMarkdown(text),
    pages: 1,
    ocrPages: 0,
    warnings: ['Legacy .doc text extraction is lossy; convert to .docx or PDF for best results.'],
  }
}

async function parsePptx(buffer: Uint8Array): Promise<ParsedDocument> {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  const slides = Object.keys(zip.files)
    .filter(path => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => slideNumber(a) - slideNumber(b))
  const parts: string[] = []
  for (const [index, path] of slides.entries()) {
    const xml = await zip.file(path)!.async('string')
    const runs = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map(match => decodeXml(match[1]!)).filter(Boolean)
    if (!runs.length) continue
    parts.push(`## Slide ${index + 1}\n\n${runs.join('\n')}`)
  }
  return { markdown: normalizeMarkdown(parts.join('\n\n')), pages: slides.length, ocrPages: 0, warnings: [] }
}

function slideNumber(path: string): number {
  return Number(/slide(\d+)\.xml$/.exec(path)?.[1] ?? 0)
}

async function parseXlsx(buffer: Uint8Array): Promise<ParsedDocument> {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  const shared: string[] = []
  const sharedFile = zip.file('xl/sharedStrings.xml')
  if (sharedFile) {
    const xml = await sharedFile.async('string')
    for (const match of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const runs = [...match[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(run => decodeXml(run[1]!))
      shared.push(runs.join(''))
    }
  }
  const sheets = Object.keys(zip.files)
    .filter(path => /^xl\/worksheets\/sheet\d+\.xml$/.test(path))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0))
  const parts: string[] = []
  for (const [index, path] of sheets.entries()) {
    const xml = await zip.file(path)!.async('string')
    const rows: string[][] = []
    for (const rowMatch of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const cell of rowMatch[1]!.matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cell[1]!
        const body = cell[2]!
        const valueMatch = /<v>([\s\S]*?)<\/v>/.exec(body)
        const inline = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(match => decodeXml(match[1]!)).join('')
        const type = /t="([^"]+)"/.exec(attrs)?.[1]
        let value = inline
        if (!value && valueMatch) {
          value = type === 's' ? (shared[Number(valueMatch[1])] ?? '') : decodeXml(valueMatch[1]!)
        }
        cells.push(value.replace(/\|/g, '\\|').replace(/\n/g, ' '))
        // Rough fill for skipped columns via r="A1" style references.
        const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1]
        if (ref) {
          const column = columnIndex(ref)
          while (cells.length < column) cells.push('')
        }
      }
      if (cells.some(cell => cell.trim())) rows.push(cells)
    }
    if (!rows.length) continue
    const width = Math.max(...rows.map(row => row.length))
    const lines = rows.map(row => `| ${[...row, ...Array(width - row.length).fill('')].join(' | ')} |`)
    lines.splice(1, 0, `| ${Array(width).fill('---').join(' | ')} |`)
    parts.push(`## Sheet ${index + 1}\n\n${lines.join('\n')}`)
  }
  return { markdown: normalizeMarkdown(parts.join('\n\n')), pages: sheets.length, ocrPages: 0, warnings: [] }
}

function columnIndex(letters: string): number {
  let value = 0
  for (const char of letters) value = value * 26 + (char.charCodeAt(0) - 64)
  return value
}

async function parseEpub(buffer: Uint8Array): Promise<ParsedDocument> {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buffer)
  const pages = Object.keys(zip.files)
    .filter(path => /\.(x?html?|xht)$/i.test(path))
    .sort()
  const parts: string[] = []
  for (const path of pages) {
    const html = await zip.file(path)!.async('string')
    const md = await turndown(html.replace(/<script[\s\S]*?<\/script>/gi, ''))
    if (md.trim()) parts.push(md.trim())
  }
  return { markdown: normalizeMarkdown(parts.join('\n\n')), pages: pages.length, ocrPages: 0, warnings: [] }
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
}

// ── PDF ────────────────────────────────────────────────────────────────────

interface PdfPageText {
  page: number
  text: string
}

async function extractPdfText(buffer: Uint8Array): Promise<PdfPageText[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const document = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  }).promise
  const pages: PdfPageText[] = []
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = await document.getPage(pageNumber)
    const content = await page.getTextContent()
    let text = ''
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (typeof item.str !== 'string') continue
      text += item.str
      if (item.hasEOL) text += '\n'
    }
    pages.push({ page: pageNumber, text: text.replace(/[ \t]+/g, ' ').trim() })
    page.cleanup()
  }
  await document.destroy().catch(() => undefined)
  return pages
}

async function renderPagePng(buffer: Uint8Array, pageNumber: number, dpi: number): Promise<Uint8Array> {
  const mupdf = await import('mupdf')
  const document = mupdf.Document.openDocument(Buffer.from(buffer), 'application/pdf')
  const page = document.loadPage(pageNumber)
  const scale = dpi / 72
  const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true)
  const png = pixmap.asPNG()
  return new Uint8Array(png)
}

async function parsePdf(buffer: Uint8Array, options: ParseOptions): Promise<ParsedDocument> {
  // A whole-document engine (OvisOCR3) beats per-page rasterization: it uses
  // native text where a page has one and OCRs only the scanned pages.
  if (options.ocrEnabled && options.ocr.recognizePdf) {
    try {
      const result = await options.ocr.recognizePdf(buffer)
      const parts = result.pages.map(page => `<!-- page: ${page.page} -->\n\n${page.text.trim()}`)
      return {
        markdown: normalizeMarkdown(parts.join('\n\n')),
        pages: result.pages.length,
        ocrPages: result.ocrPages,
        warnings: result.warnings,
      }
    } catch {
      // Fall back to the per-page text-layer + tesseract path.
    }
  }
  const pages = await extractPdfText(buffer)
  const warnings: string[] = []
  const parts: string[] = []
  let ocrPages = 0

  for (const page of pages) {
    let text = page.text
    if (options.ocrEnabled && text.replace(/\s+/g, '').length < options.ocrMinTextChars) {
      try {
        const png = await renderPagePng(buffer, page.page - 1, 200)
        const recognized = (await options.ocr.recognize(png, options.ocrLanguage)).trim()
        if (recognized) {
          text = recognized
          ocrPages++
        }
      } catch (error) {
        warnings.push(`Page ${page.page}: OCR failed (${error instanceof Error ? error.message : String(error)}).`)
      }
    }
    parts.push(`<!-- page: ${page.page} -->\n\n${text}`)
  }

  return { markdown: normalizeMarkdown(parts.join('\n\n')), pages: pages.length, ocrPages, warnings }
}
