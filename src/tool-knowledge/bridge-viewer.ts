import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'

// A private Harness can serve chat on a different origin from its anonymous
// KB. Relay only the read-only viewer resources from the configured
// public endpoint. Authenticated deployments use the shared gateway instead.
const viewerPath = /^\/api\/knowledge\/viewer\/(documents\/[\w-]+\/(citation-view|text-window|page-image|raw))$/

export function registerPublicViewer(ctx: Context, origin: string) {
  ctx.on('webserver/request', async (req, res, next) => {
    if (req.method !== 'GET' || !req.url?.startsWith('/api/knowledge/viewer/')) return next()
    const parsedUrl = new URL(req.url, origin)
    const match = viewerPath.exec(parsedUrl.pathname)
    if (!match) return next()
    const isInlineHtml = match[2] === 'raw'
    if (isInlineHtml && parsedUrl.searchParams.get('inline') !== '1') return next()
    // An anonymous KB is loopback-only. Keep that boundary on both ends
    // even when the Harness itself also accepts network connections.
    const peer = req.socket?.remoteAddress?.replace(/^::ffff:/, '')
    const hasForwarding = Object.keys(req.headers).some(
      name => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'),
    )
    const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
    const rawFetchSite = req.headers['sec-fetch-site']
    const fetchSite = (Array.isArray(rawFetchSite) ? rawFetchSite[0] : rawFetchSite)?.trim().toLowerCase()
    const rawOrigin = req.headers.origin
    const reqOrigin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin
    const originInvalid = (() => {
      if (typeof reqOrigin !== 'string') return false
      const trimmed = reqOrigin.trim()
      if (!trimmed || trimmed.toLowerCase() === 'null') return true
      let parsed: URL
      try { parsed = new URL(trimmed) } catch { return true }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== trimmed) return true
      const candidate = parsed.origin.toLowerCase()
      const normalizedHost = rawHost.toLowerCase()
      for (const proto of ['http', 'https'] as const) {
        try {
          if (new URL(`${proto}://${normalizedHost}`).origin.toLowerCase() === candidate) return false
        } catch { /* ignore */ }
      }
      return true
    })()
    if (!peer || !['127.0.0.1', '::1'].includes(peer) ||
        hasForwarding ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(rawHost) ||
        (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
        originInvalid) {
      res.writeHead(403).end()
      return
    }
    const target = new URL('/knowledge/' + match[1], origin)
    target.search = parsedUrl.search
    const closed = new AbortController()
    const cancel = () => closed.abort()
    res.once('close', cancel)
    try {
      // No client credentials, request headers, redirects, or Set-Cookie.
      const upstream = await fetch(target, {
        credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(90_000)]),
      })
      const type = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      const image = match[2] === 'page-image' && upstream.ok
      const html = isInlineHtml && upstream.ok
      const allowed = image
        ? /^image\/(png|jpeg|webp)$/.test(type ?? '')
        : html
          ? type === 'text/html'
          : type === 'application/json'
      if (!upstream.body || !allowed) {
        await upstream.body?.cancel()
        throw Error('Unexpected viewer response')
      }
      const upstreamType = upstream.headers.get('content-type')?.trim()
      res.writeHead(upstream.status, {
        'content-type': html ? (upstreamType || 'text/html') : type!,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        ...(html ? { 'content-security-policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" } : {}),
      })
      await pipeline(upstream.body as ReadableStream<Uint8Array>, res)
    } catch {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: { message: 'The knowledge viewer is unavailable.' } }))
    } finally {
      res.removeListener('close', cancel)
    }
  })
}
