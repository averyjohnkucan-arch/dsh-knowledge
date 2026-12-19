/** Build a minimal, structurally valid single-page PDF with one text line. */
export function makePdf(text: string, scan: boolean | string = false, imageSize = 0, repeats = 1, decoration = '', whiteBackground = false): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add(scan ? '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>' : '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = decoration + ' ' + (imageSize ? `q ${imageSize} 0 0 ${imageSize} 0 0 cm /Im Do Q `.repeat(repeats) : '') + `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${imageSize ? '/XObject << /Im 6 0 R >>' : ''} >> >>`)
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  if (imageSize) add('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 3 >>\nstream\n' + (whiteBackground ? 'FF>' : '30>') + '\nendstream')
  if (scan) {
    const raster = scan === 'white raster' || scan === 'ink raster'
    const image = raster ? 'q 120 0 0 160 0 0 cm /Separator Do Q' : typeof scan === 'string' ? scan : '12 20 60 60 re f'
    add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 160] /Contents 7 0 R' + (raster ? ' /Resources << /XObject << /Separator 8 0 R >> >>' : '') + ' >>')
    add(`<< /Length ${image.length} >>\nstream\n${image}\nendstream`)
    if (raster) add('<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 5 >>\nstream\n' + (scan === 'white raster' ? 'FFFF>' : 'FF00>') + '\nendstream')
  }
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}
