import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from '../src/host/engine.js'
import * as search from '../src/host/local-search.js'
import { EmbeddingAcceleration } from '../src/knowledge/embedding-acceleration.js'

const vector = (dimension = 0) => Array.from({length:1024}, (_, i) => Number(i === dimension))
let home, detach, driver
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'parallel-index-'))
  vi.stubEnv('DSH_HOME', home)
  const root = join(home, 'storages/knowledge-markdown-v1')
  await mkdir(root, {recursive:true})
  const db = new DatabaseSync(join(root, 'library.sqlite'))
  db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare('INSERT INTO config VALUES (?,?)').run('setup', JSON.stringify({status:'ready',backend:'cpu',device:'CPU'}))
  db.close()
  vi.spyOn(Engine.prototype, 'cpu').mockResolvedValue(vector())
  driver = {prepare:vi.fn(async () => {}), reference:vi.fn(async () => vector()),
    embed:vi.fn(async texts => texts.map(text => vector(Number(text) || 0)))}
  detach = search.attachIndexDriver(driver)
})
afterEach(async () => {
  detach()
  await search.closeSearch()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(home, {recursive:true,force:true})
})

async function ready() {
  await search.embedPassages(['wake'], 'index')
  await vi.waitFor(() => expect(search.setupState().parallel.status).toBe('ready'))
}

describe('automatic local indexing', () => {
  it('qualifies the same weights once and submits ordered batches, while queries use the portable CPU', async () => {
    await Promise.all([ready(), ready()])
    const texts = Array.from({length:70}, (_, i) => String(i + 1))
    expect(await search.embedPassages(texts, 'index')).toEqual(texts.map(t => vector(Number(t))))
    expect(driver.prepare).toHaveBeenCalledTimes(1)
    expect(driver.prepare.mock.calls[0][0]).toBe(join(home,'storages/knowledge-markdown-v1/models/embedding'))
    expect(driver.embed.mock.calls.slice(-3).map(([batch]) => batch.length)).toEqual([32,32,6])
    await search.embedPassages(['question'], 'query')
    expect(Engine.prototype.cpu).toHaveBeenLastCalledWith(expect.stringContaining('Query: question'))
  })

  it('keeps indexing on CPU if another runtime produces incompatible vectors', async () => {
    driver.reference.mockResolvedValue(vector(1))
    await search.embedPassages(['wake'], 'index')
    await vi.waitFor(() => expect(search.setupState().parallel.status).toBe('error'))
    expect(await search.embedPassages(['1','2'], 'index')).toEqual([vector(),vector()])
    expect(driver.embed).not.toHaveBeenCalled()
    expect(driver.prepare).toHaveBeenCalledTimes(1)
    driver.reference.mockResolvedValue(vector())
    await search.configure({}, {device:'auto'})
    await vi.waitFor(() => expect(search.setupState().parallel.status).toBe('ready'))
    expect(await search.embedPassages(['2'], 'index')).toEqual([vector(2)])
  })

  it('prepares parallel mode from one-click setup and yields across nested foreground requests', async () => {
    expect(search.setupState().settings.device).toBe('auto')
    await search.startSetup(async () => {})
    await vi.waitFor(() => expect(search.setupState().parallel.status).toBe('ready'))
    await search.configure({}, {schedule:'always'})
    const endFirst = await search.enterForeground()
    const endSecond = await search.enterForeground()
    expect(await search.embedPassages(['1'], 'index')).toEqual([vector()])
    endFirst()
    expect(await search.embedPassages(['2'], 'index')).toEqual([vector()])
    expect(driver.embed).not.toHaveBeenCalled()
    endSecond()
    expect(await search.embedPassages(['3'], 'index')).toEqual([vector(3)])
  })

  it.each(['single','cpu','gpu','igpu','npu'])('preserves the single-device choice %s', async device => {
    vi.spyOn(Engine.prototype, 'start').mockImplementation(() => {})
    await search.configure({}, {device})
    expect(search.setupState().parallel).toBeUndefined()
    expect(search.setupState().settings.device).toBe(device)
    await search.embedPassages(['1'], 'index')
    expect(driver.prepare).not.toHaveBeenCalled()
    expect(driver.embed).not.toHaveBeenCalled()
  })

  it('retries a failed batch on CPU and honors cancellation without disabling the scheduler', async () => {
    await ready()
    const abort = new AbortController()
    driver.embed.mockImplementationOnce(async () => { abort.abort(); throw abort.signal.reason })
    await expect(search.embedPassages(['1'], 'index', abort.signal)).rejects.toThrow()
    expect(search.setupState().parallel.status).toBe('ready')
    driver.embed.mockRejectedValueOnce(new Error('Worker unavailable'))
    expect(await search.embedPassages(['1','2'], 'index')).toEqual([vector(),vector()])
    expect(search.setupState().parallel.message).toMatch(/Worker unavailable/)
  })

  it('dispatches through the production scheduler to four qualified devices concurrently', async () => {
    const manager = new EmbeddingAcceleration(true)
    vi.spyOn(manager, 'warm').mockResolvedValue()
    vi.spyOn(manager, 'updateGpus').mockResolvedValue()
    vi.spyOn(manager, 'status').mockResolvedValue({status:'ready', devices:[]})
    const names = ['CPU','NPU','GPU:intel','GPU:main']
    const waiting = new Map()
    manager.lanes = names.map(device => ({device,enabled:true,qualified:true,pending:0,milliseconds:1,
      tail:Promise.resolve(),worker:{dispose() {},request:({text}) => new Promise(resolve => {
        waiting.set(device, () => resolve({vector:vector(Number(text)),elapsedMs:1}))
      })}}))
    try {
      await ready()
      driver.embed.mockImplementation((texts, signal) => manager.embed(texts,'index',signal))
      const work = search.embedPassages(['1','2','3','4'], 'index')
      await vi.waitFor(() => expect([...waiting.keys()].sort()).toEqual([...names].sort()))
      for (const done of [...waiting.values()].reverse()) done()
      expect(await work).toEqual([vector(1),vector(2),vector(3),vector(4)])
    } finally { manager.dispose() }
  })
})
