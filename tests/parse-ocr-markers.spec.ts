import { afterEach, describe, expect, it, vi } from 'vitest'

const ocrPdfTextMock = vi.fn()
const parsePdfPagesInWorkerMock = vi.fn()

vi.mock('../src/knowledge/ocr.js', () => ({
  isOcrReady: () => true,
  ocrPdfText: (...args: unknown[]) => ocrPdfTextMock(...args),
}))

vi.mock('../src/knowledge/pdf-parse-client.js', () => ({
  PdfParseUnavailable: class PdfParseUnavailable extends Error {},
  disposePdfParseWorker: () => {},
  pdfParseSignal: (signal?: AbortSignal) => signal ?? new AbortController().signal,
  parsePdfPagesInWorker: (...args: unknown[]) => parsePdfPagesInWorkerMock(...args),
}))

import { parseDocumentBuffer } from '../src/knowledge/parse.js'

afterEach(() => {
  ocrPdfTextMock.mockReset()
  parsePdfPagesInWorkerMock.mockReset()
})

describe('parsePdf -> ocrPdfText includePageMarkers forwarding (Issue #10)', () => {
  it('forwards { includePageMarkers: true } on empty-text scanned PDF OCR fallback', async () => {
    parsePdfPagesInWorkerMock.mockResolvedValue({ text: '', pages: [] })
    ocrPdfTextMock.mockResolvedValue('recognized scan text')
    const out = await parseDocumentBuffer(new Uint8Array([1, 2, 3]), 'scan.pdf', 'application/pdf', undefined, { markPages: true })
    expect(out).toBe('recognized scan text')
    expect(ocrPdfTextMock).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.any(AbortSignal),
      undefined,
      undefined,
      { includePageMarkers: true },
    )
  })

  it('forwards { includePageMarkers: true } on corrupt-text-layer OCR fallback', async () => {
    // Average line length < 5 triggers layout reassembly (fails on invalid bytes) then ocrFallback.
    parsePdfPagesInWorkerMock.mockResolvedValue({ text: 'a\nb\nc\nd', pages: ['a\nb\nc\nd'] })
    ocrPdfTextMock.mockResolvedValue('repaired scan text')
    const out = await parseDocumentBuffer(new Uint8Array([1, 2, 3]), 'corrupt.pdf', 'application/pdf', undefined, { markPages: true })
    expect(out).toBe('repaired scan text')
    expect(ocrPdfTextMock).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.any(AbortSignal),
      undefined,
      undefined,
      { includePageMarkers: true },
    )
  })
})
