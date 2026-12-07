import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { OvisOcr, discoverOvis } from '../lib/testing.js'
import { tempDir } from './helpers.mjs'

const worker = `
process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    const response = {
      version: 1, id: request.id, status: 'complete', review_pages: [],
      page_results: [
        { page: 1, text: 'Scanned hello', method: 'ovisocr3' },
        { page: 2, text: 'Native text', method: 'native_pdf' },
      ],
    }
    process.stdout.write(JSON.stringify(response) + '\\n')
  }
})
process.stdin.on('end', () => process.exit(0))
`

test('ovis worker protocol: page results map to pages', async () => {
  const dir = tempDir('kb2-ovis-')
  const script = join(dir, 'worker.mjs')
  writeFileSync(script, worker)
  const ocr = new OvisOcr({
    python: process.execPath,
    packageDir: dir,
    modelDir: '-m',
    timeoutMs: 5000,
    dpi: 200,
  })
  // The fake worker is run as `python -m ovisocr3_pipeline worker ...`, so
  // point python at a wrapper that executes the script instead.
  const wrapper = join(dir, 'python.sh')
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`)
  chmodSync(wrapper, 0o755)
  const real = new OvisOcr({ python: wrapper, packageDir: dir, modelDir: dir, timeoutMs: 5000, dpi: 200 })
  const result = await real.recognizePdf(new Uint8Array([1, 2, 3]))
  await real.dispose()
  await ocr.dispose()
  assert.equal(result.pages.length, 2)
  assert.equal(result.pages[0].text, 'Scanned hello')
  assert.equal(result.ocrPages, 1)
  assert.equal(result.complete, true)
})

test('discoverOvis finds a managed release and model', async () => {
  const home = tempDir('kb2-home-')
  const root = join(home, 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
  const release = join(root, 'releases', 'r1')
  const model = join(root, 'models', 'm1')
  mkdirSync(join(release, 'venv', 'bin'), { recursive: true })
  mkdirSync(join(release, 'package', 'ovisocr3_pipeline'), { recursive: true })
  mkdirSync(model, { recursive: true })
  writeFileSync(join(release, 'venv', 'bin', 'python'), '')
  writeFileSync(join(model, 'ovisocr3-installed.json'), '{}')
  const found = await discoverOvis(home)
  assert.ok(found)
  assert.equal(found.modelDir, model)
  assert.ok(found.python.endsWith('venv/bin/python'))
})

test('discoverOvis returns undefined without a model', async () => {
  assert.equal(await discoverOvis(tempDir('kb2-empty-')), undefined)
})
