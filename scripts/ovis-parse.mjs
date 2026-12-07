import { readFileSync } from 'node:fs'
import { parseFile, OvisOcr, discoverOvis } from '../lib/testing.js'

const options = await discoverOvis(process.env.DSH_HOME ?? '/home/user/.dsh')
if (!options) throw new Error('Ovis not discovered')
console.log('using', options.modelDir)
const ocr = new OvisOcr(options)
const started = Date.now()
const parsed = await parseFile('scanned.pdf', new Uint8Array(readFileSync('/tmp/kb2-docs/eng/scanned.pdf')), {
  ocr, ocrEnabled: true, ocrLanguage: 'eng', ocrMinTextChars: 16,
})
console.log('ms:', Date.now() - started)
console.log('pages:', parsed.pages, 'ocrPages:', parsed.ocrPages)
console.log(JSON.stringify(parsed.markdown.slice(0, 300)))
await ocr.dispose()
