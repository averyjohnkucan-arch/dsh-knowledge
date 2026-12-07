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

export function KnowledgeSource(props: SourceProps): React.ReactElement {
  const info = props.useTabInfo()
  const href = info.tab.navigation.params?.href ?? ''
  const target = useMemo(() => parseTarget(href), [href])
  const [doc, setDoc] = useState<DocumentResponse | undefined>()
  const [chunk, setChunk] = useState<ChunkResponse | undefined>()
  const [error, setError] = useState<string | undefined>()
  const citedRef = useRef<HTMLDivElement | null>(null)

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
    const lines = text.split('\n')
    let lineStart = 1
    let lineEnd = 1
    let from = 1
    let to = lines.length
    if (located !== undefined) {
      lineStart = text.slice(0, located.start).split('\n').length
      lineEnd = text.slice(0, located.end).split('\n').length
      from = Math.max(1, lineStart - WINDOW_LINES)
      to = Math.min(lines.length, lineEnd + WINDOW_LINES)
    }
    return { from, to, lineStart, lineEnd, lines }
  }, [doc, chunk])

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
        <div style={{ overflow: 'auto', padding: '8px 0', flex: 1, minHeight: 0 }}>
          {view.lines.slice(view.from - 1, view.to).map((line, index) => {
            const number = view.from + index
            const cited = number >= view.lineStart && number <= view.lineEnd
            return (
              <div key={number} ref={cited && number === view.lineStart ? citedRef : undefined} className={`kb-source-line${cited ? ' kb-cited' : ''}`}>
                <span className="kb-source-line-number">{number}</span>{line}
              </div>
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
        if (sidebar.mounted.getSnapshot() === undefined || sidebar.mounted.getSnapshot() === null) return
        sidebar.openTab(TAB_ID, { params: { href: target.href, title: anchor.textContent ?? 'Knowledge source' } })
        event.preventDefault()
        event.stopPropagation()
      }
      document.addEventListener('click', onClick, true)
      return () => { style.remove(); document.removeEventListener('click', onClick, true) }
    })
  })
}
