import * as mupdf from 'mupdf'
import { readFileSync, writeFileSync } from 'node:fs'

const input = process.argv[2] ?? '/tmp/kb2-docs/eng/refunds.pdf'
const output = process.argv[3] ?? '/tmp/kb2-docs/eng/scanned.pdf'
const doc = mupdf.Document.openDocument(readFileSync(input), 'application/pdf')
const page = doc.loadPage(0)
const pixmap = page.toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceRGB, false, true)
writeFileSync('/tmp/kb2-page.png', Buffer.from(pixmap.asPNG()))
console.log('png written')
