import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { Engine } from '../src/host/engine.js'
import { ModelProcess } from '../src/runtime/process.js'
import * as local from '../src/host/local-search.js'

const mocks = vi.hoisted(() => ({ download:vi.fn(), installOcr:vi.fn(), verifyOcr:vi.fn(), ocrReady:false }))
vi.mock('../src/runtime/assets.js', () => ({
  models: Object.fromEntries(['embedding','reranker'].map(kind => [kind,{files:[{path:'weights',bytes:1}]}])),
  installModel: mocks.download,
}))
vi.mock('../src/host/ocr.js', () => ({
  platformSupported:true, preferredBackendReady: async () => mocks.ocrReady, installedBackend: () => mocks.ocrReady ? 'ovis' : undefined,
  installOcr:mocks.installOcr, verifyOcr:mocks.verifyOcr,
  OcrWorker: class { constructor(root) { this.root = root } close() {} },
}))
let home
const applySearch = vi.fn(), applyOcr = vi.fn()
const ready = () => vi.waitFor(() => expect(local.setupState().automatic?.status).toBe('ready'))
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'knowledge-auto-'))
  vi.stubEnv('DSH_HOME', home)
  vi.clearAllMocks()
  mocks.ocrReady = false
  mocks.download.mockImplementation(async (root, kind) => {
    await mkdir(join(root, kind), {recursive:true})
    await writeFile(join(root,kind,'weights'), 'x')
  })
  mocks.installOcr.mockResolvedValue('ovis')
  mocks.verifyOcr.mockImplementation(async () => { mocks.ocrReady = true })
  vi.spyOn(ModelProcess.prototype, 'call').mockResolvedValue([])
  vi.spyOn(Engine.prototype, 'candidates').mockResolvedValue([])
  vi.spyOn(Engine.prototype, 'cpu').mockImplementation(async text => /violin|Rainfall/.test(text) ? [0,1] : [1,0])
  vi.spyOn(Engine.prototype, 'score').mockImplementation(async (_q,text) => text.startsWith('Saturn') ? 1 : 0)
})
afterEach(async () => {
  await local.closeSearch()
  vi.restoreAllMocks()
  await rm(home,{recursive:true,force:true})
})
it('starts once on activation, verifies both search models and OCR, and reuses them across restart', async () => {
  local.startAutomaticSetup(true,applySearch,applyOcr)
  local.startAutomaticSetup(true,applySearch,applyOcr)
  await ready()
  expect(mocks.download.mock.calls.map(call => call[1])).toEqual(['embedding','reranker'])
  expect(applySearch).toHaveBeenCalledOnce()
  expect(mocks.verifyOcr).toHaveBeenCalledOnce()
  expect(applyOcr).toHaveBeenCalledOnce()
  expect(local.documentSetupState('new-base',true)).toMatchObject({status:'ready',backend:'ovis'})
  await local.closeSearch()
  local.startAutomaticSetup(false,applySearch,applyOcr)
  await ready()
  expect(mocks.download).toHaveBeenCalledTimes(2)
  expect(mocks.installOcr).toHaveBeenCalledOnce()
})
it('leaves an existing provider alone and can retry an OCR-only setup failure', async () => {
  local.startAutomaticSetup(false,applySearch,applyOcr)
  expect(local.setupState().automatic).toBeUndefined()
  mocks.installOcr.mockRejectedValueOnce(new Error('Network offline'))
  local.startAutomaticSetup(true,applySearch,applyOcr)
  await vi.waitFor(() => expect(local.setupState().automatic).toMatchObject({status:'error',step:'ocr',error:'Network offline'}))
  expect(local.setupState().setup.status).toBe('ready')
  expect(applyOcr).not.toHaveBeenCalled()
  local.startAutomaticSetup(false,applySearch,applyOcr)
  await ready()
  expect(mocks.download).toHaveBeenCalledTimes(2)
  expect(applyOcr).toHaveBeenCalledOnce()
})
it('resumes an interrupted automatic transfer without a user click', async () => {
  mocks.download.mockImplementationOnce(async (_root,_kind,_report,signal) => new Promise((_,reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {once:true})))
  local.startAutomaticSetup(true,applySearch,applyOcr)
  await vi.waitFor(() => expect(mocks.download).toHaveBeenCalledOnce())
  await local.closeSearch()
  local.startAutomaticSetup(false,applySearch,applyOcr)
  await ready()
  expect(mocks.download.mock.calls.map(call => call[1])).toEqual(['embedding','embedding','reranker'])
  expect(applySearch).toHaveBeenCalledOnce()
  expect(applyOcr).toHaveBeenCalledOnce()
})

it('migrates managed OCR for a base using external search and never changes its search settings', async () => {
  local.startAutomaticSetup({search:false,ocr:true},applySearch,applyOcr)
  await ready()
  expect(applySearch).not.toHaveBeenCalled()
  expect(mocks.download).not.toHaveBeenCalled()
  expect(applyOcr).toHaveBeenCalledOnce()
  expect(mocks.verifyOcr).toHaveBeenCalledOnce()
  await local.closeSearch()
  local.startAutomaticSetup({search:false,ocr:true},applySearch,applyOcr)
  await local.closeSearch()
  expect(mocks.installOcr).toHaveBeenCalledOnce()
})
it('keeps an explicitly selected document provider while restoring missing search models', async () => {
  local.startAutomaticSetup({search:true,ocr:false},applySearch,applyOcr)
  await ready()
  expect(applySearch).toHaveBeenCalledOnce()
  expect(mocks.installOcr).not.toHaveBeenCalled()
  expect(applyOcr).not.toHaveBeenCalled()
})

it('can interrupt automatic search, opt out on restart, and explicitly resume', async () => {
  mocks.download.mockImplementationOnce(async (_root,_kind,_report,signal) => new Promise((_,reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {once:true})))
  local.startAutomaticSetup(true,applySearch,applyOcr)
  await vi.waitFor(() => expect(mocks.download).toHaveBeenCalledOnce())
  await local.closeSearch()
  local.pauseAutomaticSetup()
  expect(local.setupState()).toMatchObject({automatic:{status:'paused'},setup:{status:'new'}})
  local.startAutomaticSetup({search:true,ocr:true},applySearch,applyOcr)
  await ready()
  expect(applyOcr).toHaveBeenCalledOnce()
})

it('retains an old library’s global provider ownership after an OCR-only migration and restart', async () => {
  expect(local.canSelectAutomaticDefaults(true)).toBe(false)
  local.startAutomaticSetup({search:false,ocr:true,selectDefaults:false},applySearch,applyOcr)
  await ready()
  await local.closeSearch()
  expect(local.canSelectAutomaticDefaults(true)).toBe(false)
  expect(mocks.download).not.toHaveBeenCalled()
})
