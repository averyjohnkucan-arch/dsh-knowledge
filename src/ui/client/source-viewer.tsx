/**
 * Right-sidebar source viewer: a citation click opens the cited document,
 * scrolls to the passage and pulses a highlight. The upstream plugin has no
 * markdown-snapshot endpoint, so the viewer talks to the document detail and
 * chunk list routes that already exist.
 * @module dsh-knowledge/client/source-viewer
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'

const TAB_ID = 'dsh-knowledge-source'
const WINDOW_LINES = 60

export const SOURCE_CSS = `@keyframes kb-cite-pulse{0%,45%{background:#f5cb5588}100%{background:#f5cb5528}}
.kb-cited{animation:kb-cite-pulse 1.8s ease-out;background:#f5cb5528;border-left:3px solid #ce9b13}
.kb-source-line{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.7 ui-monospace,monospace;padding:1px 8px}
.kb-source-line-number{display:inline-block;min-width:3.5em;opacity:.55;user-select:none}
@media (prefers-reduced-motion:reduce){.kb-cited{animation:none;background:#f5cb5544}}
a[href*="/knowledge/documents/"][href*="chunk="] svg{display:none}
a[href*="/knowledge/documents/"][href*="chunk="]{display:inline-block;padding:.08em .45em;margin:0 .18em;border:1px solid #8884;border-radius:.4em;background:#8882;color:inherit;font-size:.78em;line-height:1.5;text-decoration:none}
a[href*="/knowledge/documents/"][href*="chunk="]:hover{text-decoration:underline}
a[href*="/knowledge/documents/"][href*="raw?"]:not([href*="chunk="]){display:inline-block;padding:.08em .4em;margin:0 .18em;border:1px solid #2563eb44;border-radius:.4em;color:#1d4ed8;background:#2563eb12;font-size:.78em;line-height:1.5;text-decoration:none}
a[href*="/knowledge/documents/"][href*="raw?"]:not([href*="chunk="]):hover{text-decoration:underline}
a.kb-original-link{display:inline-block;padding:.08em .4em;margin:0 .18em;border:1px solid #2563eb44;border-radius:.4em;color:#1d4ed8;background:#2563eb12;font-size:.78em;line-height:1.5;text-decoration:none}
a.kb-original-link:hover{text-decoration:underline}
.kb-setup-banner{position:fixed;right:16px;bottom:16px;z-index:9999;max-width:340px;padding:10px 12px;border:1px solid #2563eb44;border-radius:10px;background:#ffffffee;box-shadow:0 8px 24px #0002;color:#111;font:12px/1.6 system-ui,sans-serif}
`

interface TabInfo { tab: { navigation: { params?: { href?: string; title?: string } } } }
interface SourceProps { useTabInfo: () => TabInfo }

interface DocumentResponse {
  title?: string
  fileName?: string
  rawText?: string
  sourceType?: string
  processing?: { revision?: string }
}
interface ChunkResponse { id: string; text: string; index?: number }

interface CitationTarget { docId: string; chunkId?: string; page?: number; href: string }

function parseTarget(href: string): CitationTarget | undefined {
  try {
    const url = new URL(href, window.location.origin)
    const match = /^\/knowledge\/documents\/([A-Za-z0-9_-]+)\/raw$/.exec(url.pathname)
    if (match === null || url.origin !== window.location.origin) return undefined
    const chunkId = url.searchParams.get('chunk') ?? undefined
    const pageParam = /#page=(\d+)/.exec(url.hash)?.[1]
    const page = pageParam === undefined ? undefined : Number(pageParam)
    return { docId: match[1]!, ...(chunkId !== undefined ? { chunkId } : {}), ...(page !== undefined ? { page } : {}), href: url.href }
  } catch {
    return undefined
  }
}

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin' })
  const body = await response.json() as { ok?: boolean; value?: T; error?: { message?: string } }
  if (!response.ok || body.ok !== true) throw new Error(body.error?.message ?? `HTTP ${response.status}`)
  return body.value as T
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Locate the chunk inside the document text (exact first, whitespace-normalized second). */
export function locateChunk(text: string, chunkText: string): { start: number; end: number } | undefined {
  if (chunkText.length === 0) return undefined
  const exact = text.indexOf(chunkText)
  if (exact >= 0) return { start: exact, end: exact + chunkText.length }
  const needle = normalizeText(chunkText)
  if (needle.length === 0) return undefined
  // Walk whitespace-normalized text while mapping back to raw offsets.
  const normalized: string[] = []
  const rawIndex: number[] = []
  let pendingSpace = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (/\s/.test(char)) { pendingSpace = true; continue }
    if (pendingSpace && normalized.length > 0) { normalized.push(' '); rawIndex.push(index) }
    pendingSpace = false
    normalized.push(char); rawIndex.push(index)
  }
  const haystack = normalized.join('')
  const found = haystack.indexOf(needle)
  if (found < 0) return undefined
  const start = rawIndex[found]!
  const end = rawIndex[found + needle.length - 1]! + 1
  return { start, end }
}

interface MarkdownBlock { html: string; start: number; end: number }

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function inlineMarkdown(value: string): string {
  let out = escapeHtml(value)
  out = out.replace(/`([^`]+)`/g, '<code style="background:#8881;padding:1px 4px;border-radius:4px;font-size:.92em">$1</code>')
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
  return out
}

function renderMarkdown(text: string): MarkdownBlock[] {
  const lines = text.split('\n')
  const blocks: MarkdownBlock[] = []
  const push = (html: string, start: number, end: number): void => { blocks.push({ html, start, end }) }
  let index = 0
  const isBlockStart = (line: string): boolean =>
    /^#{1,6}\s/.test(line) || /^```/.test(line) || /^>\s?/.test(line) || /^(?:[-*+]|\d+\.)\s/.test(line) || /^---+$/.test(line.trim()) || line.includes('|')
  while (index < lines.length) {
    const line = lines[index]!
    if (line.trim() === '') { index += 1; continue }
    const start = index + 1
    if (/^```/.test(line)) {
      const body: string[] = []
      index += 1
      while (index < lines.length && !/^```/.test(lines[index]!)) { body.push(lines[index]!); index += 1 }
      index += 1
      push(`<pre style="background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:8px;overflow:auto;font-size:12.5px;line-height:1.6"><code>${escapeHtml(body.join('\n'))}</code></pre>`, start, Math.min(index, lines.length))
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      const size = [24, 21, 18, 16, 15, 14][heading[1]!.length - 1] ?? 14
      push(`<h${heading[1]!.length} style="font-size:${size}px;line-height:1.35;margin:14px 0 6px">${inlineMarkdown(heading[2]!)}</h${heading[1]!.length}>`, start, start)
      index += 1
      continue
    }
    if (/^---+$/.test(line.trim())) { push('<hr style="border:none;border-top:1px solid #8883;margin:14px 0">', start, start); index += 1; continue }
    if (/^>\s?/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && /^>\s?/.test(lines[index]!)) { quoted.push(lines[index]!.replace(/^>\s?/, '')); index += 1 }
      push(`<blockquote style="margin:12px 0;padding:8px 14px;border-left:3px solid #ce9b13;background:#ce9b1310;color:#333">${quoted.map(q => `<p style="margin:4px 0">${inlineMarkdown(q)}</p>`).join('')}</blockquote>`, start, index)
      continue
    }
    if (line.includes('|') && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1]!)) {
      const cells = (row: string): string[] => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())
      const header = cells(line)
      index += 2
      const rows: string[][] = []
      while (index < lines.length && lines[index]!.includes('|') && lines[index]!.trim() !== '') { rows.push(cells(lines[index]!)); index += 1 }
      push(`<div style="overflow:auto;margin:12px 0"><table style="border-collapse:collapse;width:100%;font-size:13px"><thead><tr>${header.map(cell => `<th style="text-align:left;padding:6px 10px;border-bottom:2px solid #8883">${inlineMarkdown(cell)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td style="padding:6px 10px;border-bottom:1px solid #8882;vertical-align:top">${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`, start, index)
      continue
    }
    if (/^(?:[-*+]|\d+\.)\s/.test(line)) {
      const items: string[] = []
      while (index < lines.length && /^(?:[-*+]|\d+\.)\s/.test(lines[index]!)) { items.push(lines[index]!.replace(/^(?:[-*+]|\d+\.)\s/, '')); index += 1 }
      const ordered = /^\d+\.\s/.test(line)
      const tag = ordered ? 'ol' : 'ul'
      push(`<${tag} style="margin:8px 0 8px 22px;padding:0">${items.map(item => `<li style="margin:4px 0">${inlineMarkdown(item)}</li>`).join('')}</${tag}>`, start, index)
      continue
    }
    const paragraph: string[] = [line]
    index += 1
    while (index < lines.length && lines[index]!.trim() !== '' && !isBlockStart(lines[index]!)) { paragraph.push(lines[index]!); index += 1 }
    push(`<p style="margin:10px 0">${paragraph.map(inlineMarkdown).join(' ')}</p>`, start, index)
  }
  return blocks
}

export function KnowledgeSource(props: SourceProps): React.ReactElement {
  const info = props.useTabInfo()
  const href = info.tab.navigation.params?.href ?? ''
  const target = useMemo(() => parseTarget(href), [href])
  const [doc, setDoc] = useState<DocumentResponse | undefined>()
  const [chunk, setChunk] = useState<ChunkResponse | undefined>()
  const [error, setError] = useState<string | undefined>()

  useEffect(() => {
    if (target === undefined) { setError('This citation is not a document source.'); return }
    let cancelled = false
    void (async () => {
      try {
        const document = await fetchJson<DocumentResponse>(`/knowledge/documents/${encodeURIComponent(target.docId)}`)
        const chunks = await fetchJson<ChunkResponse[]>(`/knowledge/documents/${encodeURIComponent(target.docId)}/chunks?includeEmbeddings=false&limit=2000`)
        if (cancelled) return
        setDoc(document)
        setChunk(chunks.find(entry => entry.id === target.chunkId))
        setError(undefined)
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure))
      }
    })()
    return () => { cancelled = true }
  }, [target])

  const view = useMemo(() => {
    if (doc?.rawText === undefined) return undefined
    const text = doc.rawText
    const located = chunk === undefined ? undefined : locateChunk(text, chunk.text)
    let lineStart = 1
    let lineEnd = 1
    if (located !== undefined) {
      lineStart = text.slice(0, located.start).split('\n').length
      lineEnd = text.slice(0, located.end).split('\n').length
    }
    return { text, lineStart, lineEnd, blocks: renderMarkdown(text) }
  }, [doc, chunk])

  const citedRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    citedRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [view])

  const title = doc?.fileName ?? doc?.title ?? info.tab.navigation.params?.title ?? 'Source'

  return (
    <section style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid #8883' }}>
        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</strong>
        {view !== undefined && <small style={{ opacity: .65 }}>Lines {view.lineStart}–{view.lineEnd}</small>}
        <a href={href} target="_blank" rel="noreferrer" style={{ marginLeft: 'auto', fontSize: 12 }}>Open original</a>
      </header>
      {error !== undefined && <p style={{ padding: 12, color: '#b91c1c' }}>{error}</p>}
      {doc === undefined && error === undefined && <p style={{ padding: 12, opacity: .7 }}>Loading source…</p>}
      {doc !== undefined && view === undefined && <p style={{ padding: 12, opacity: .7 }}>This document has no stored text to preview.</p>}
      {view !== undefined && (
        <div style={{ overflow: 'auto', padding: '14px 18px 32px', flex: 1, minHeight: 0, font: '14px/1.7 system-ui,sans-serif', color: '#111' }}>
          {view.blocks.map((block, index) => {
            const cited = block.end >= view.lineStart && block.start <= view.lineEnd
            const first = cited && (index === 0 || !(view.blocks[index - 1]!.end >= view.lineStart && view.blocks[index - 1]!.start <= view.lineEnd))
            return (
              <div
                key={`${block.start}-${index}`}
                ref={first ? citedRef : undefined}
                className={`kb-md-block${cited ? ' kb-cited' : ''}`}
                data-line-start={block.start}
                data-line-end={block.end}
                style={{ padding: '2px 8px', borderRadius: 6 }}
                dangerouslySetInnerHTML={{ __html: block.html }}
              />
            )
          })}
        </div>
      )}
      {chunk !== undefined && view !== undefined && view.lineStart === 1 && view.lineEnd === 1 && (
        <p style={{ padding: 12, fontSize: 12, opacity: .7 }}>The cited passage could not be located; showing the document from the top.</p>
      )}
    </section>
  )
}

export function installKnowledgeSource(ctx: Context): void {
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
    const sidebar = (scope as unknown as { sidebarRight: { mounted: { getSnapshot(): unknown }; openTab(kind: string, options: { params: { href: string; title: string } }): void } }).sidebarRight
    const tabs = (scope as unknown as { sidebarRightTabs: { register(value: unknown): () => void } }).sidebarRightTabs
    const slots = (scope as unknown as { slots: { inject(name: string, callback: () => void): void; register(options: unknown, component: unknown): unknown } }).slots
    scope.effect(() => tabs.register({ id: TAB_ID, kind: TAB_ID, title: () => 'Source', guide: [] }))
    slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, KnowledgeSource))
    scope.effect(() => {
      const style = document.createElement('style')
      style.textContent = SOURCE_CSS
      document.head.append(style)
      const onClick = (event: MouseEvent): void => {
        if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        const anchor = (event.target as Element)?.closest?.('a[href]')
        if (anchor === null || anchor === undefined || anchor.hasAttribute('data-knowledge-source-external')) return
        const destination = anchor.getAttribute('href') ?? ''
        const target = parseTarget(destination)
        if (target === undefined) return
        if (target.chunkId === undefined) {
          // Plain original-file link: keep the conversation and open the file
          // in a new tab instead of navigating away.
          window.open(target.href, '_blank', 'noopener,noreferrer')
          event.preventDefault()
          event.stopPropagation()
          return
        }
        try {
          sidebar.openTab(TAB_ID, { params: { href: target.href, title: anchor.textContent ?? 'Knowledge source' } })
        } catch {
          window.open(target.href, '_blank', 'noopener,noreferrer')
        }
        event.preventDefault()
        event.stopPropagation()
      }
      document.addEventListener('click', onClick, true)
      // Guarantee the little original-file link beside every citation, even
      // when the model only copied the first link from the tool output. Chat
      // streams mutate the DOM per token, so coalesce full-document scans into
      // one frame instead of running a query on every mutation record.
      let linksScheduled = false
      const ensureOriginalLinks = (): void => {
        for (const anchor of document.querySelectorAll('a[href*="/knowledge/documents/"][href*="chunk="]')) {
          try {
            const url = new URL((anchor as HTMLAnchorElement).href)
            url.searchParams.delete('chunk')
            const expected = url.toString()
            const next = anchor.nextElementSibling
            // The tool output already ships both links, but only the injected
            // one carries our class. Check the existing sibling's href too, or
            // a model that copied both links would get a third one.
            if (next?.classList.contains('kb-original-link') === true) continue
            if (next instanceof HTMLAnchorElement && next.href === expected) continue
            const link = document.createElement('a')
            link.className = 'kb-original-link'
            link.href = expected
            link.target = '_blank'
            link.rel = 'noreferrer'
            link.textContent = '↗ original'
            anchor.after(link)
          } catch {
            // ignore malformed anchors
          }
        }
      }
      const scheduleOriginalLinks = (): void => {
        if (linksScheduled) return
        linksScheduled = true
        const run = (): void => { linksScheduled = false; ensureOriginalLinks() }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
        else setTimeout(run, 50)
      }
      ensureOriginalLinks()
      const observer = new MutationObserver(scheduleOriginalLinks)
      observer.observe(document.body, { childList: true, subtree: true })

      // First-run onboarding: show download/loading progress until every
      // required model reports ready. Optional steps (the managed OCR
      // pipeline) never keep the banner — or its 3-second poll — alive.
      let banner: HTMLDivElement | undefined
      let timer: ReturnType<typeof setInterval> | undefined
      let disposed = false
      const stopPolling = (): void => {
        if (timer !== undefined) { clearInterval(timer); timer = undefined }
      }
      const renderSetup = (value: { ready: boolean; steps: Array<{ label: string; state: string; progress: number; optional?: boolean }> }): void => {
        if (disposed) return
        const required = value.steps.filter(step => step.optional !== true)
        if (value.ready || required.length === 0) {
          banner?.remove(); banner = undefined
          stopPolling()
          return
        }
        if (banner === undefined) {
          banner = document.createElement('div')
          banner.className = 'kb-setup-banner'
          document.body.append(banner)
        }
        banner.replaceChildren()
        const title = document.createElement('strong')
        title.textContent = 'Setting up the knowledge base…'
        banner.append(title)
        for (const step of required) {
          banner.append(document.createElement('br'))
          banner.append(document.createTextNode(
            `${step.state === 'ready' ? '✓' : step.state === 'downloading' ? `${step.progress}%` : step.state === 'error' ? '!' : '…'} ${step.label}`,
          ))
        }
      }
      const pollSetup = async (): Promise<void> => {
        if (disposed) return
        try {
          const response = await fetch('/knowledge/setup-status', { credentials: 'same-origin' })
          if (!response.ok) {
            // 401/403 means no session for this page (e.g. the sign-in screen);
            // retrying every 3s forever only adds noise. A later sign-in
            // reloads the page and starts a fresh poll.
            stopPolling()
            return
          }
          const body = await response.json() as { ok?: boolean; value?: { ready: boolean; steps: Array<{ label: string; state: string; progress: number; optional?: boolean }> } }
          if (body.ok === true && body.value !== undefined) renderSetup(body.value)
        } catch {
          // Plugin restarting or offline: keep the existing cadence.
        }
      }
      timer = setInterval(() => { void pollSetup() }, 3000)
      void pollSetup()
      return () => {
        disposed = true
        stopPolling()
        observer.disconnect(); style.remove(); document.removeEventListener('click', onClick, true)
        banner?.remove()
        banner = undefined
      }
    })
  })
}
