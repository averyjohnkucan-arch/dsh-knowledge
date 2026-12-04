import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { installOcr3, ocr3Paths, ocr3Runtime, qualifyOcr3, verifyOcr3Pin } from '../src/host/ocr3.js'

const f = await vi.hoisted(async () => {
  const {createHash} = await import('node:crypto')
  const digest = value => createHash('sha256').update(value).digest('hex')
  const file = (name, body) => ({name,bytes:Buffer.byteLength(body),sha256:digest(body)})
  const repo = 'averyjohnkucan-arch/ovis-ocr3-pipeline', commit = 'a'.repeat(40)
  const model = 'test/ocr', revision = '4'.repeat(40), weights = 'fixture weights'
  const manifest = {repo,tag:'v0.1.0',source:model,revision,weight:{
    path:'model.safetensors',bytes:weights.length,sha256:digest(weights),parts:[{name:'test-part'}]},
    support:{name:'support.tgz',files:[]}}
  const body = JSON.stringify(manifest), wheel = 'fixture wheel', url = 'https://raw.githubusercontent.com/'+repo+'/'+commit+'/model-assets.json'
  const pin = {repository:repo,model,revision,weightBytes:weights.length,weightSha256:digest(weights),release:{
    tag:'v0.1.0',commit,profile:'tested',hardware:{compute:8,memoryMiB:1,driver:1},
    worker:file('ovisocr3_pipeline-0.1.0-py3-none-any.whl',wheel),manifest:{url,...file('model-assets.json',body)},
  }}
  return {body,wheel,weights,pin}
})
vi.mock('../src/runtime/ocr3/release.json', () => ({default:f.pin}))

let temp
afterEach(async () => { vi.unstubAllGlobals();vi.unstubAllEnvs();if(temp) await rm(temp,{recursive:true,force:true}) })

it('runs the owner installer before inference setup, records link reuse and requires a separate scan qualification', async () => {
  temp=await mkdtemp(join(tmpdir(),'ocr3-fork-'))
  const canonical=join(temp,'canonical'), root=join(temp,'profile'), paths=ocr3Paths(root)
  await mkdir(canonical);await writeFile(join(canonical,'model.safetensors'),f.weights)
  vi.stubEnv('DSH_KNOWLEDGE_OCR3_MODEL_DIR',canonical)
  vi.stubEnv('DSH_KNOWLEDGE_OCR3_PYTHON',process.execPath)
  const network=vi.fn(async url => new Response(url.endsWith('.whl') ? f.wheel : f.body))
  vi.stubGlobal('fetch',network)
  const run=vi.fn(async (_command,args,_env,_signal,report) => {
    if (args.includes('--target')) {
      const pkg=join(paths.worker,'ovisocr3_pipeline')
      await mkdir(pkg,{recursive:true})
      await writeFile(join(pkg,'cli.py'),'# test fixture')
      await writeFile(join(pkg,'model-assets.json'),f.body)
    } else if(args[2]==='install') {
      expect(await readFile(join(paths.model,'model.safetensors'),'utf8')).toBe(f.weights)
      report('Verified existing model.safetensors; skipped weight downloads')
    } else { expect(args[2]).toBe('doctor') }
  })
  const bootstrap=vi.fn(async () => ({python:process.execPath,uv:'test-uv'}))
  const signal=new AbortController().signal
  expect(await installOcr3(root,bootstrap,run,()=>{},signal)).toBe('ovis3-bf16')
  expect(network.mock.calls.map(([url]) => url)).toEqual([
    'https://github.com/'+f.pin.repository+'/releases/download/v0.1.0/'+f.pin.release.worker.name,
    f.pin.release.manifest.url,
  ])
  expect(ocr3Runtime(root)).toBeUndefined()
  expect(ocr3Runtime(root,false)?.python).toBe(process.execPath)
  await qualifyOcr3(root)
  const qualified=JSON.parse(await readFile(paths.receipt))
  expect(qualified.modelInstall).toEqual({reusedWeight:true,weightPayloads:0,supportPayloads:0})
  expect(qualified).toMatchObject({revision:f.pin.revision,profile:'tested',worker:f.pin.release.worker.sha256})
  expect(await installOcr3(root,bootstrap,run,()=>{},signal)).toBe('ovis3-bf16')
  expect(network).toHaveBeenCalledTimes(2)
  expect(bootstrap).toHaveBeenCalledOnce()
  await writeFile(join(canonical,'model.safetensors'),'changed fixture')
  expect(ocr3Runtime(root)).toBeUndefined()
})

it('accepts a hashed runtime requirements file only at the pinned owner commit', () => {
  const file = { ...f.pin.release.manifest, url:f.pin.release.manifest.url.replace('model-assets.json','requirements.txt'), requireHashes:true }
  const pin = { ...f.pin, release:{...f.pin.release,runtimeLock:file} }
  expect(() => verifyOcr3Pin(pin)).not.toThrow()
  expect(() => verifyOcr3Pin({...pin,release:{...pin.release,runtimeLock:{...file,url:'https://example.org/runtime.txt'}}})).toThrow(/verified owner release/)
})
