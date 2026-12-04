import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { firstVisibleGpu } from '../src/host/ocr.js'
import { linkOcr3Cache, ocr3Paths, ocr3Result, ocr3Runtime, validateOcr3Manifest } from '../src/host/ocr3.js'

vi.mock('../src/runtime/ocr3/release.json', () => ({ default: {
  repository:'owner/ocr', model:'test/ocr3', revision:'ocr3-revision', weightBytes:4,
  weightSha256:'upstream-digest', release:{tag:'v1',profile:'selected',worker:{sha256:'worker-digest'}},
} }))

let root
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'dsh-managed-ocr3-')) })
afterEach(async () => { await rm(root, {recursive:true,force:true}) })

const spec = (path, body) => ({path,bytes:Buffer.byteLength(body),sha256:createHash('sha256').update(body).digest('hex')})

it('links only matching files, leaving the canonical directory and mismatched candidates untouched', async () => {
  const model = join(root,'managed'), source = join(root,'source'), stale = join(root,'old')
  await mkdir(join(source,'prompts'),{recursive:true})
  await mkdir(stale)
  await writeFile(join(source,'model.safetensors'),'ocr3')
  await writeFile(join(stale,'model.safetensors'),'ocr2')
  await writeFile(join(source,'prompts','chart.txt'),'read the chart')
  const manifest = {weight:spec('model.safetensors','ocr3'),support:{files:[spec('prompts/chart.txt','read the chart'),spec('missing','x')]}}
  await linkOcr3Cache(model,manifest,[stale,source],new AbortController().signal)
  const canonical = await stat(join(source,'model.safetensors')), linked = await stat(join(model,'model.safetensors'))
  expect([linked.dev,linked.ino]).toEqual([canonical.dev,canonical.ino])
  expect(await readFile(join(model,'prompts/chart.txt'),'utf8')).toBe('read the chart')
  await expect(lstat(join(model,'missing'))).rejects.toHaveProperty('code','ENOENT')
  expect(await readFile(join(stale,'model.safetensors'),'utf8')).toBe('ocr2')
  await expect(lstat(join(source,'ovisocr3-installed.json'))).rejects.toHaveProperty('code','ENOENT')
})
it('rejects a legacy receipt and a changed model revision', async () => {
  await writeFile(join(root,'installed.json'),JSON.stringify({backend:'ovis-bf16'}))
  expect(ocr3Runtime(root)).toBeUndefined()
  expect(ocr3Paths(root).model).toBe(join(root,'ocr3','models','ocr3-revision'))
  const manifest={repo:'owner/ocr',tag:'v1',source:'test/ocr3',revision:'ocr3-revision',
    weight:{path:'model.safetensors',bytes:4,sha256:'upstream-digest'},support:{files:[]}}
  expect(() => validateOcr3Manifest(manifest)).not.toThrow()
  expect(() => validateOcr3Manifest({...manifest,revision:'ocr2-revision'})).toThrow(/pins differ/)
})
it('binds page citations to UTF-16 offsets in the exact Markdown emitted by the selected worker', () => {
  const reply={backend:'ovis3-bf16',profile:'selected',source:{revision:'ocr3-revision'},pages:2,
    markdown:'表📚\n\nSecond',review_pages:[2],page_results:[{page:1,text:'表📚'},{page:2,text:'Second'}]}
  const value=ocr3Result(reply)
  expect(value.page_spans).toEqual([{page:1,start:0,end:3},{page:2,start:5,end:11}])
  expect(value.markdown.slice(value.page_spans[1].start,value.page_spans[1].end)).toBe('Second')
  expect(value.review_pages).toEqual({2:['OCR review required']})
  expect(value.processorVersion).toContain('ocr3-revision')
  expect(() => ocr3Result({...reply,profile:'unused variant'})).toThrow(/profile/)
  expect(() => ocr3Result({...reply,markdown:'different text'})).toThrow(/offsets/)
})
it('honors CUDA device visibility when choosing the worker', () => {
  const csv='0, GPU-d6a, 7.5, 12000, 590.1\n1, GPU-d6b, 12.0, 24000, 595.1'
  expect(firstVisibleGpu(csv,undefined)[0]).toBe('0')
  expect(firstVisibleGpu(csv,'1,0')[0]).toBe('1')
  expect(firstVisibleGpu(csv,'GPU-d6b')[0]).toBe('1')
  expect(firstVisibleGpu(csv,'')).toBeUndefined()
  expect(firstVisibleGpu(csv,'-1')).toBeUndefined()
})
