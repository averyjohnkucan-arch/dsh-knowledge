import * as mupdf from 'mupdf'
import { makePdf } from '../tests/helpers.mjs'
import { TesseractOcr } from '../lib/testing.js'

const pdf = makePdf('Refunds within thirty days')
const doc = mupdf.Document.openDocument(Buffer.from(pdf), 'application/pdf')
const page = doc.loadPage(0)
const pixmap = page.toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceRGB, false, true)
const png = new Uint8Array(pixmap.asPNG())
console.log('rendered png bytes:', png.length)

const ocr = new TesseractOcr('/tmp/kb2-ocr-cache')
const started = Date.now()
const text = await ocr.recognize(png, 'eng')
console.log('ocr ms:', Date.now() - started)
console.log('ocr text:', JSON.stringify(text.trim().slice(0, 200)))
await ocr.dispose()
