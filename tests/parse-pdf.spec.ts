import { beforeEach, expect, it, vi } from 'vitest'
import { parseDocumentBuffer } from '../src/knowledge/parse.js'
import { makePdf } from './helpers/native-pdf.js'
import { isolatedHome } from './helpers/isolated-home.js'
import { ocrMinFreeGpuMiB, ocrSettings } from '../src/knowledge/ocr-fallback.js'
import { withNativeOwner } from '../src/knowledge/native-scope.js'

beforeEach(isolatedHome)

const body = Array.from({ length: 8 }, (_, n) => 'Line ' + n + ' of the native text on the court form.').join(') Tj 0 -30 Td (')

it('accepts small rectangular checkboxes and rules on a searchable form', async () => {
  const boxes = Array.from({ length: 16 }, (_, i) => (50 + 20 * i) + ' 80 12 12 re S').join(' ')
  const warn = vi.spyOn(console, 'warn')
  try {
    await expect(parseDocumentBuffer(makePdf(body, false, 0, 1, boxes), 'form.pdf')).resolves.toContain('Line 7')
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('OCR unavailable'))
  } finally { warn.mockRestore() }
})

it('keeps a dense searchable layer on a full-page facsimile', async () => {
  await expect(parseDocumentBuffer(makePdf(body, false, 790), 'opinion.pdf')).resolves.toContain('Line 7')
})

it('keeps dense native text beside decorative outlines without a false OCR warning', async () => {
  // Glyph-sized vector decoration beside a complete text layer must not be
  // mistaken for outlined lettering (the original 29/29 PDF rejection).
  const triangles = Array.from({ length: 12 }, (_, i) => {
    const x = 30 + 20 * i
    return x + ' 90 m ' + (x + 5) + ' 105 l ' + (x + 10) + ' 90 l h'
  }).join(' ') + ' f'
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await expect(parseDocumentBuffer(makePdf(body, false, 0, 1, triangles), 'report.pdf')).resolves.toContain('Line 7')
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('OCR unavailable'))
  } finally { warn.mockRestore() }
})

it('keeps CPU opt-in and the reserve mount-local, with environment precedence', () => {
  vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', undefined)
  vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_GPU_MIB', undefined)
  withNativeOwner(new Map(), () => {
    ocrSettings().ocrCpuFallback = true
    ocrSettings().ocrMinFreeGpuMiB = 512
    expect(ocrMinFreeGpuMiB()).toBe(512)
  })
  expect(ocrSettings().ocrCpuFallback).toBe(false)
  expect(ocrMinFreeGpuMiB()).toBe(4096)
  vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_MIB', '128')
  vi.stubEnv('DSH_KNOWLEDGE_OCR_MIN_FREE_GPU_MIB', '0')
  expect(ocrMinFreeGpuMiB()).toBe(0)
})
