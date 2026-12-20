import { isBlockedUrlHost } from './url-host.js'
import { decodeMarkup } from './text-encoding.js'
import { isIP } from 'node:net'
import { httpFetch, normalizeHostname, pinAddress, resolveAllAddresses } from './net.js'
import { untilAbort } from './shared-work.js'
import { extractHtmlDocument } from './parse.js'
import { readResponseBytes } from './response-body.js'

const MAX_URL_BYTES = 8 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

export { isBlockedUrlHost } from './url-host.js'

function documentFormat(url: URL, type: string): 'html' | 'markdown' {
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html'
  if (type === 'text/markdown' || type === 'text/x-markdown') return 'markdown'
  if (/\.(?:md|markdown)$/i.test(url.pathname) && ['', 'text/plain', 'application/octet-stream'].includes(type)) return 'markdown'
  if (type === '') return 'html' // Legacy servers that omit the header.
  throw new Error(`Expected an HTML page or Markdown document (content-type: ${type})`)
}

/** Fetch and extract one snapshot for both import and refresh. The time
 * budget covers every redirect, retry and body read. */
export async function fetchUrlDocument(url: string, external: AbortSignal): Promise<{ title: string; text: string }> {
  const signal = AbortSignal.any([external, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
  const source = await fetchUrlSource(url, signal)
  const extracted = source.format === 'markdown' ? { title: '', text: source.text } : await extractHtmlDocument(source.text)
  signal.throwIfAborted()
  if (!extracted.text.trim()) throw new Error('URL returned no extractable text')
  return extracted
}

/** Read the live document without refreshing or replacing the indexed copy. */
export async function fetchUrlSource(url: string, external: AbortSignal): Promise<{ format: 'html' | 'markdown'; text: string }> {
  const signal = AbortSignal.any([external, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
  let current: URL
  try { current = new URL(url) } catch { throw new Error('invalid URL') }
  for (let hop = 0; hop <= 5; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error(`URL protocol not allowed: ${current.protocol}`)
    signal.throwIfAborted()
    const host = normalizeHostname(current.hostname)
    if (isBlockedUrlHost(host)) throw new Error(`URL host not allowed: ${host}`)
    // Resolve once, reject the whole set if any address is private, then pin
    // the connection to that address. Without this a second DNS answer could
    // point at a private host between the check and the connect (rebinding).
    let dispatcher: ReturnType<typeof pinAddress> | undefined
    if (isIP(host) === 0) {
      const addresses = await untilAbort(resolveAllAddresses(host, isBlockedUrlHost), signal)
      signal.throwIfAborted()
      dispatcher = pinAddress(addresses[0]!.address, addresses[0]!.family)
    }
    let response: Response | undefined
    try {
      response = await httpFetch(current.toString(), {
        method: 'GET', headers: { 'user-agent': 'dsh-knowledge/0.1 (+knowledge-base-import)' },
        signal, redirect: 'manual',
        ...(dispatcher !== undefined ? { dispatcher } : {}),
      })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location) throw new Error(`URL redirect without Location (HTTP ${response.status})`)
        const next = new URL(location, current)
        if (current.protocol === 'https:' && next.protocol !== 'https:') throw new Error('Refused an insecure HTTPS redirect')
        current = next
        continue
      }
      if (!response.ok) throw new Error(`URL fetch failed: HTTP ${response.status}`)
      if (response.status !== 200 || response.headers.has('content-range')) {
        throw new Error('URL did not return a complete document (HTTP ' + response.status + ')')
      }
      const mime = response.headers.get('content-type') ?? ''
      const type = mime.split(';', 1)[0].trim().toLowerCase()
      const format = documentFormat(current, type)
      const bytes = await readResponseBytes(response, MAX_URL_BYTES, signal, () => new Error('URL document exceeds the 8 MiB limit'))
      let text: string
      if (format === 'html') text = decodeMarkup(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), true, mime)
      else {
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
        catch { throw new Error('Markdown URL must contain UTF-8 text') }
      }
      if (format === 'markdown' && text.includes('\0')) throw new Error('Markdown URL contains binary data')
      signal.throwIfAborted()
      return { format, text }
    } finally {
      // Redirects and rejected MIME/status responses may still own a connection.
      if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
      await dispatcher?.close().catch(() => {})
    }
  }
  throw new Error('URL redirect limit exceeded')
}
