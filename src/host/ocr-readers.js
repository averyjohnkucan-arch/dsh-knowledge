import { renderedPages } from './pdf.js';

// Decode one frame at a time. A scanned TIFF or animated image can contain several pages.
async function* pagesOf(bytes, suffix, name, signal) {
  if (suffix === 'pdf' || suffix === 'bmp') {
    yield* renderedPages(bytes, suffix === 'pdf' ? 'application/pdf' : 'image/bmp', signal);
    return;
  }
  const { default: sharp } = await import('sharp');
  const metadata = await sharp(bytes).metadata();
  const pages = metadata.pages || 1;
  for (let index = 0; index < pages; index++) {
    signal.throwIfAborted();
    const png = await sharp(bytes, { page: index, pages: 1 }).autoOrient()
      .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    yield { number: index + 1, pages, image: { bytes: png, name: name + '-page-' + (index + 1) + '.png', mime: 'image/png' } };
  }
}

export async function readRegisteredPages(bytes, suffix, name, settings, ask, local, signal) {
  const spans = new Map(local?.page_spans.map(span => [span.page, span]));
  const page_spans = [];
  const sections = [];
  let length = 0, pages = 0, described = false;
  function append(section) {
    const start = length + (sections.length ? 2 : 0);
    sections.push(section);
    length = start + section.length;
    return start;
  }
  for await (const view of pagesOf(bytes, suffix, name, signal)) {
    signal.throwIfAborted();
    if (local && view.pages !== local.pages) throw new Error('The image reader and local OCR reported different page counts.');
    pages = view.pages;
    let words = '';
    if (settings.ocrModel) {
      words = (await ask(settings.ocrModel, 'ocr', view.image, signal)).trim();
      if (words === 'NO_TEXT') words = '';
    } else {
      const span = spans.get(view.number);
      if (span) words = local.markdown.slice(span.start, span.end);
    }
    if (settings.descriptionModel) {
      const figure = (await ask(settings.descriptionModel, 'description', view.image, signal)).trim();
      if (figure && figure !== 'NO_FIGURE') {
        words = [words, '### Image and chart description\n\n' + figure].filter(Boolean).join('\n\n');
        described = true;
      }
    }
    if (pages > 1) append('<!-- Page ' + view.number + ' -->');
    if (words) page_spans.push({ page: view.number, start: append(words), end: length });
  }
  signal.throwIfAborted();
  if (local && !described) return local;
  if (!page_spans.length) throw new Error('The selected readers found no text or figures in this document.');
  // JavaScript string offsets are the UTF-16 offsets used by saved Markdown citations.
  return { ...local, status: 'complete', pages, complete_pages: pages, review_pages: local?.review_pages || {},
    markdown: sections.join('\n\n') + '\n', page_spans };
}
