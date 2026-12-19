import { expect, it, vi } from 'vitest'
import { withNativeOwner } from '../src/knowledge/native-scope.js'
import { ocrError } from '../src/knowledge/ocr-protocol.js'
import { ocrPdfText } from '../src/knowledge/ocr.js'
import { cpuOcrPages, ocrSettings, recognizeLayout } from '../src/knowledge/ocr-fallback.js'
import { ovisOcrPdfPages } from '../src/knowledge/ovis.js'
import { splitMarkedPages } from '../src/knowledge/page-markers.js'

vi.mock('../src/knowledge/ovis.js', () => ({ ovisOcrPdfPages: vi.fn() }))
vi.mock('../src/knowledge/ocr-fallback.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/knowledge/ocr-fallback.js')>(),
  cpuOcrPages: vi.fn(),
}))

it.each(['ocr_gpu_busy', 'ocr_unavailable'])('uses CPU only when enabled on %s and preserves page numbers', async code => {
  await withNativeOwner(new Map(), async () => {
    vi.mocked(ovisOcrPdfPages).mockRejectedValue(ocrError(code, 'no GPU'))
    const subset = new Uint8Array([3])
    const words = new Map()
    const scan = () => ocrPdfText(new Uint8Array(), undefined, [{ text: 'cover', scan: false }, { text: '', scan: true }], subset, { words })
    await expect(scan()).rejects.toMatchObject({ code })
    ocrSettings().ocrCpuFallback = true
    const boxes = { width: 600, height: 800, words: [] }
    vi.mocked(cpuOcrPages).mockResolvedValueOnce([{ page: 1, text: 'invoice', verifiedOcr: true, boxes }])
    expect(splitMarkedPages(await scan())).toMatchObject([{ pageIndex: 0, text: 'cover' }, { pageIndex: 1, text: 'invoice' }])
    expect([...words]).toEqual([[1, boxes]])
    expect(cpuOcrPages).toHaveBeenLastCalledWith(subset, 1, undefined)
    vi.mocked(ovisOcrPdfPages).mockRejectedValueOnce(ocrError('ocr_incomplete', 'missing'))
    await expect(scan()).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })
})

it('keeps text and word coordinates together when a block pass recovers a missing paragraph', async () => {
  const first = { text: 'Inspection report. Recheck before release.' }
  const block = { text: 'Inspection report. The gauge measured 12 mm in March. Recheck before release.',
    boxes: { width: 500, height: 600, words: [] } }
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(block)
  expect(await recognizeLayout(read)).toBe(block)
  expect(read.mock.calls).toEqual([['3'], ['6']])
})

it('preserves a short reading when the retry repeats, replaces or fails to recover content', async () => {
  const first = { text: 'Inspection report. Recheck before release.' }
  for (const text of [first.text.repeat(5), 'one two three four five six seven eight nine ten', '']) {
    expect(await recognizeLayout(async mode => mode === '3' ? first : { text })).toBe(first)
  }
  expect(await recognizeLayout(vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('timeout')))).toBe(first)
})

it('skips the retry on dense pages, uses sparse mode on empty pages and honors cancellation', async () => {
  const dense = vi.fn().mockResolvedValue({ text: 'A'.repeat(512) })
  await recognizeLayout(dense)
  expect(dense.mock.calls).toEqual([['3']])
  const sparse = vi.fn().mockResolvedValueOnce({ text: '' }).mockResolvedValueOnce({ text: 'stamp' })
  expect(await recognizeLayout(sparse)).toEqual({ text: 'stamp' })
  expect(sparse.mock.calls).toEqual([['3'], ['11']])
  const controller = new AbortController()
  await expect(recognizeLayout(async mode => {
    if (mode === '6') controller.abort()
    return { text: 'partial' }
  }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
