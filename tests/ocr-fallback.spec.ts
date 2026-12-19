import { expect, it, vi } from 'vitest'
import { withNativeOwner } from '../src/knowledge/native-scope.js'
import { ocrError } from '../src/knowledge/ocr-protocol.js'
import { ocrPdfText } from '../src/knowledge/ocr.js'
import { cpuOcrPages, ocrSettings } from '../src/knowledge/ocr-fallback.js'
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
