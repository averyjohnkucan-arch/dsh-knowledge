import { afterEach, describe, expect, it, vi } from 'vitest'
import * as pageMarkers from '../src/knowledge/page-markers.js'

const ocrCalls: Array<{ includePageMarkers?: boolean }> = []
vi.mock('../src/knowledge/pdf-parse-client.js', () => ({
  parsePdfPagesInWorker: vi.fn(async () => ({ text: 'a\nb\nc', pages: ['a\nb\nc'] })),
  PdfParseUnavailable: class PdfParseUnavailable extends Error {},
  pdfParseSignal: (signal?: AbortSignal) => signal ?? new AbortController().signal,
  disposePdfParseWorker: vi.fn(async () => {}),
}))
vi.mock('../src/knowledge/ocr.js', () => ({
  isOcrReady: () => true,
  ocrPdfText: vi.fn(async (_bytes: Uint8Array, _signal?: AbortSignal, _native?: unknown, _subset?: unknown, options?: { includePageMarkers?: boolean }) => {
    ocrCalls.push({ includePageMarkers: options?.includePageMarkers })
    if (options?.includePageMarkers) {
      const token = pageMarkers.createPageToken()
      return `${pageMarkers.pageMarker(1, token)}\nRecovered OCR paragraph with full readable content.`
    }
    return 'Recovered OCR paragraph with full readable content.'
  }),
}))

import { parseDocumentBuffer } from '../src/knowledge/parse.js'

/** Build a valid single-page PDF with 3 short 1-char lines (avgLine = 1 < 5).
 *  With a 55-char page marker comment prepended, unstripped avgLine would be
 *  (55 + 1 + 1 + 1) / 4 = 14.5 >= 12 — which MUST NOT fool the quality gate. */
function makeShortLinePdf(): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = [
    'BT /F1 12 Tf 72 720 Td (a) Tj ET',
    'BT /F1 12 Tf 72 680 Td (b) Tj ET',
    'BT /F1 12 Tf 72 640 Td (c) Tj ET',
  ].join('\n')
  add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}

afterEach(() => {
  ocrCalls.length = 0
  pageMarkers.clearPageTokens()
})

describe('Audit #6A #5: parsePdf page-marker quality gate & token cleanup', () => {
  it('strips page markers before measuring reassembled line length and releases discarded tokens on fallthrough to OCR', async () => {
    const createdTokens: string[] = []
    const origCreate = pageMarkers.createPageToken
    const createSpy = vi.spyOn(pageMarkers, 'createPageToken').mockImplementation(() => {
      const token = origCreate()
      createdTokens.push(token)
      return token
    })
    try {
      const result = await parseDocumentBuffer(makeShortLinePdf(), 'corrupt.pdf', 'application/pdf', undefined, { markPages: true })
      // Must NOT falsely pass reassembled avgLine >= 12 because of the 55-char marker;
      // must fall through to OCR with includePageMarkers: true!
      expect(ocrCalls).toEqual([{ includePageMarkers: true }])
      expect(result).toContain('Recovered OCR paragraph with full readable content.')

      // The returned OCR token must be live, while any earlier discarded reassembly token must be released:
      const parsedPages = pageMarkers.splitMarkedPages(result)
      expect(parsedPages).toHaveLength(1)
      expect(parsedPages?.[0]?.pageIndex).toBe(0)
      expect(createdTokens.length).toBeGreaterThanOrEqual(2)
      const discardedToken = createdTokens[0]!
      const returnedToken = createdTokens.at(-1)!
      expect(discardedToken).not.toBe(returnedToken)
      expect(pageMarkers.splitMarkedPages(`<!-- dsh-page:${discardedToken}:1 -->\nprobe`)).toBeUndefined()
      expect(pageMarkers.splitMarkedPages(`<!-- dsh-page:${returnedToken}:1 -->\nprobe`)).toBeDefined()
    } finally {
      createSpy.mockRestore()
    }
  })
})
