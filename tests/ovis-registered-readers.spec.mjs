import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PDFDocument } from 'mupdf'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeSearch, configure, readOcr, visionFingerprint } from '../src/host/local-search.js'
import { OcrWorker } from '../src/host/ocr.js'

const scan = await readFile(new URL('../src/runtime/ocr/runtime-support/probe.png', import.meta.url))
const settings = { ocrModel: 'lab/reader', descriptionModel: 'lab/caption' }
let home, local, calls, description
const host = {
  get(service) {
    if (service === 'attachments') return { saveImage: async image => {
      expect(image.mediaType).toBe('image/png')
      expect(image.data.length).toBeGreaterThan(50)
      return { id: 'test-image' }
    } }
    if (service === 'llm') return {
      listProviders: () => [{id:'lab'}],
      listModels: () => ['reader','caption'].map(id => ({id, inputModalities:['image']})),
      async *stream(req) {
        calls.push(req.model)
        yield { type:'text-delta', text:req.model === 'reader' ? 'Total 🚲 4827' : description }
        yield { type:'finish', reason:{kind:'stop'} }
      },
    }
  },
}
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'knowledge-registered-readers-'))
  vi.stubEnv('DSH_HOME',home)
  local = vi.spyOn(OcrWorker.prototype,'convert')
  calls = []
  description = 'The blue bar represents 12 kg.'
})
afterEach(async () => {
  await closeSearch()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(home,{recursive:true,force:true})
})

it('uses each selected Harness model for every PDF page and retains UTF-16 citation offsets', async () => {
  const pdf = new PDFDocument()
  for (let index=0; index<2; index++) {
    const page = pdf.addPage([0,0,220,180],0,{},'10 10 40 50 re f')
    pdf.insertPage(-1,page)
    page.destroy()
  }
  const out = pdf.saveToBuffer()
  const bytes = Buffer.from(out.asUint8Array())
  out.destroy(); pdf.destroy()
  await configure(host,settings)
  const result = await readOcr(bytes,'pdf',undefined,30000,host,'Chart')
  expect(calls).toEqual(['reader','caption','reader','caption'])
  expect(local).not.toHaveBeenCalled()
  expect(result.pages).toBe(2)
  for (const span of result.page_spans)
    expect(result.markdown.slice(span.start,span.end)).toBe('Total 🚲 4827\n\n### Image and chart description\n\n' + description)
})

it('keeps local transcription with only a description model and preserves unchanged pages', async () => {
  const original = {status:'complete',pages:1,complete_pages:1,markdown:'Ovis 🚲 4827\n',
    page_spans:[{page:1,start:0,end:'Ovis 🚲 4827'.length}],review_pages:{1:['check numeral']}}
  local.mockResolvedValue(original)
  await configure(host,{descriptionModel:settings.descriptionModel})
  const enhanced = await readOcr(scan,'png',undefined,30000,host,'Receipt')
  expect(enhanced.markdown).toBe('Ovis 🚲 4827\n\n### Image and chart description\n\n'+description+'\n')
  expect(enhanced.review_pages).toEqual(original.review_pages)
  description = 'NO_FIGURE'
  expect(await readOcr(scan,'png',undefined,30000,host,'Receipt')).toBe(original)
  expect(calls).toEqual(['caption','caption'])
})

it('honors OCR alone, then returns to the managed reader when both dropdowns are cleared', async () => {
  await configure(host,{ocrModel:settings.ocrModel})
  const configured = visionFingerprint(true)
  expect((await readOcr(scan,'png',undefined,30000,host)).markdown).toBe('Total 🚲 4827\n')
  expect(calls).toEqual(['reader'])
  await configure(host,{ocrModel:'',descriptionModel:''})
  expect(visionFingerprint(true)).toBe('')
  expect(configured).not.toBe('')
  const answer = { status:'partial' }
  local.mockResolvedValue(answer)
  expect(await readOcr(scan,'png',undefined,30000)).toBe(answer)
})

it('sends both frames of an animated image to the selected reader', async () => {
  // Two 16-by-16 frames with different colors.
  const gif = Buffer.from('R0lGODlhEAAQAIEAAP8AAAAAAAAAAAAAACH5BAAHAAAALAAAAAAQABAAAAgdAAEIHEiwoMGDCBMqXMiwocOHECNKnEixosWBAQEAIfkEAQcAAQAsAAAAABAAEACBAAD/AAAAAAAAAAAACB0AAQgcSLCgwYMIEypcyLChw4cQI0qcSLGixYEBAQA7','base64')
  await configure(host,{ocrModel:settings.ocrModel})
  const result = await readOcr(gif,'gif',undefined,30000,host,'Animation')
  expect(calls).toEqual(['reader','reader'])
  expect(result.page_spans.map(span=>span.page)).toEqual([1,2])
})

it('preserves the failure of an incomplete local transcription before asking for captions', async () => {
  const partial = {status:'partial',pages:2,complete_pages:1}
  local.mockResolvedValue(partial)
  await configure(host,{descriptionModel:settings.descriptionModel})
  expect(await readOcr(scan,'png',undefined,30000,host)).toBe(partial)
  expect(calls).toEqual([])
})
