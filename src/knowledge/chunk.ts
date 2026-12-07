/**
 * Markdown-aware chunking with exact source offsets.
 *
 * Blocks are the unit of structure: headings, paragraphs, lists, tables, code
 * fences and page markers. A chunk is a contiguous slice of the document
 * Markdown, so `charStart`/`charEnd` always point at the exact text a citation
 * will highlight. Overlap is produced by starting the next chunk inside the
 * previous chunk's range — never by synthesizing duplicated text.
 * @module dsh-knowledge/knowledge/chunk
 */

export interface Block {
  kind: 'heading' | 'paragraph' | 'list' | 'table' | 'code'
  text: string
  start: number
  end: number
  page: number | null
  headingLevel?: number
}

export interface ChunkDraft {
  index: number
  text: string
  heading: string
  pageStart: number | null
  pageEnd: number | null
  charStart: number
  charEnd: number
  tokens: number
}

export interface ChunkOptions {
  chunkSize: number
  chunkOverlap: number
}

const PAGE_MARKER = /^<!--\s*page:\s*(\d+)\s*-->$/i

/** Rough token count: Latin words ×1.3 plus one token per CJK character. */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
  const words = text.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g, ' ')
    .split(/\s+/).filter(Boolean).length
  return Math.max(1, Math.round(words * 1.3 + cjk))
}

/** Split Markdown into structural blocks with exact offsets and page numbers. */
export function splitBlocks(markdown: string): Block[] {
  const blocks: Block[] = []
  const lines: Array<{ text: string; start: number; end: number }> = []
  let offset = 0
  for (const line of markdown.split('\n')) {
    const start = offset
    const end = offset + line.length
    lines.push({ text: line, start, end })
    offset = end + 1
  }

  let page: number | null = null
  let paragraph: { lines: string[]; start: number; end: number } | null = null
  let i = 0

  const flush = (): void => {
    if (!paragraph) return
    const text = paragraph.lines.join('\n')
    if (text.trim()) blocks.push({ kind: 'paragraph', text, start: paragraph.start, end: paragraph.end, page })
    paragraph = null
  }

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.text.trim()

    const pageMatch = PAGE_MARKER.exec(trimmed)
    if (pageMatch) {
      flush()
      page = Number(pageMatch[1])
      i++
      continue
    }

    if (/^(```|~~~)/.test(trimmed)) {
      flush()
      const fence = trimmed.slice(0, 3)
      const start = line.start
      const body: string[] = [line.text]
      let end = line.end
      i++
      while (i < lines.length) {
        body.push(lines[i]!.text)
        end = lines[i]!.end
        const closing = lines[i]!.text.trim().startsWith(fence) && lines[i]!.text.trim() === fence
        i++
        if (closing) break
      }
      blocks.push({ kind: 'code', text: body.join('\n'), start, end, page })
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line.text)
    if (heading) {
      flush()
      blocks.push({ kind: 'heading', text: line.text, start: line.start, end: line.end, page, headingLevel: heading[1]!.length })
      i++
      continue
    }

    if (/^\s*\|.*\|\s*$/.test(line.text)) {
      flush()
      const start = line.start
      const body: string[] = [line.text]
      let end = line.end
      i++
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!.text)) {
        body.push(lines[i]!.text)
        end = lines[i]!.end
        i++
      }
      blocks.push({ kind: 'table', text: body.join('\n'), start, end, page })
      continue
    }

    if (/^\s*([-*+]|\d+[.)])\s+/.test(line.text)) {
      flush()
      const start = line.start
      const body: string[] = [line.text]
      let end = line.end
      i++
      while (i < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!.text) || /^\s{2,}\S/.test(lines[i]!.text))) {
        body.push(lines[i]!.text)
        end = lines[i]!.end
        i++
      }
      blocks.push({ kind: 'list', text: body.join('\n'), start, end, page })
      continue
    }

    if (!trimmed) {
      flush()
      i++
      continue
    }

    paragraph ??= { lines: [], start: line.start, end: line.end }
    paragraph.lines.push(line.text)
    paragraph.end = line.end
    i++
  }
  flush()
  return blocks
}

/** Split one oversized block at sentence boundaries under the token budget. */
function splitOversized(text: string, start: number, budget: number): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = []
  let cursor = 0
  while (cursor < text.length) {
    const remaining = text.slice(cursor)
    if (estimateTokens(remaining) <= budget) {
      out.push({ text: remaining, start: start + cursor, end: start + text.length })
      break
    }
    // Grow a window until the budget is reached, then back up to a sentence end.
    let end = Math.min(remaining.length, cursor + budget * 4)
    const window = text.slice(cursor, end)
    const lastBreak = Math.max(
      window.lastIndexOf('. '), window.lastIndexOf('。'), window.lastIndexOf('! '), window.lastIndexOf('? '), window.lastIndexOf('\n'),
    )
    if (lastBreak > window.length * 0.4) end = cursor + lastBreak + 1
    out.push({ text: text.slice(cursor, end), start: start + cursor, end: start + end })
    cursor = end
  }
  return out
}

/** Produce chunks covering `markdown` in order, with overlap. */
export function chunkMarkdown(markdown: string, options: ChunkOptions): ChunkDraft[] {
  const gap = Math.max(0, options.chunkOverlap)
  const blocks = splitBlocks(markdown)
  if (!blocks.length) return []

  // Expand blocks that exceed the budget into sentence-sized pieces.
  const expanded: Block[] = []
  for (const block of blocks) {
    const tokens = estimateTokens(block.text)
    if (tokens > options.chunkSize && (block.kind === 'paragraph' || block.kind === 'list')) {
      for (const piece of splitOversized(block.text, block.start, options.chunkSize)) {
        expanded.push({ ...block, text: piece.text, start: piece.start, end: piece.end })
      }
    } else {
      expanded.push(block)
    }
  }

  const chunkTokenCounts = expanded.map(block => estimateTokens(block.text))
  const chunks: ChunkDraft[] = []

  let start = 0
  while (start < expanded.length) {
    let end = start
    let tokens = 0
    while (end < expanded.length) {
      const blockTokens = chunkTokenCounts[end]!
      if (end > start && tokens + blockTokens > options.chunkSize) break
      tokens += blockTokens
      end++
    }
    if (end === start) end = start + 1

    const first = expanded[start]!
    const last = expanded[end - 1]!
    const pageStart = first.page
    const pageEnd = last.page

    // Heading path: every heading up to the deepest one the chunk reaches,
    // so a chunk that carries "## Refunds" is labelled with that section.
    const stack: Array<{ level: number; text: string }> = []
    for (let b = 0; b < end; b++) {
      const block = expanded[b]!
      if (block.kind !== 'heading') continue
      const level = block.headingLevel ?? 1
      while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop()
      stack.push({ level, text: block.text.replace(/^#{1,6}\s+/, '').trim() })
    }
    const heading = stack.map(entry => entry.text).join(' > ')

    const charStart = first.start
    const charEnd = last.end
    const text = markdown.slice(charStart, charEnd)

    chunks.push({
      index: chunks.length,
      text,
      heading,
      pageStart,
      pageEnd,
      charStart,
      charEnd,
      tokens: estimateTokens(text),
    })

    if (end >= expanded.length) break

    // Overlap: re-include trailing blocks that fit in the overlap budget,
    // but always make forward progress.
    let next = end
    if (gap > 0) {
      let overlapTokens = 0
      let candidate = end
      while (candidate > start + 1) {
        const blockTokens = chunkTokenCounts[candidate - 1]!
        if (overlapTokens + blockTokens > gap) break
        overlapTokens += blockTokens
        candidate--
      }
      next = Math.max(candidate, start + 1, end - 1)
    }
    start = next
  }

  return chunks
}
