import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { it, expect, onTestFinished, vi } from 'vitest'
import { clientMode } from '../src/ui/client/reader-layout.js'
import { registerPublicViewer } from '../src/tool-knowledge/bridge-viewer.js'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

it('relays only viewer GETs to the configured public KB without sharing browser credentials', async () => {
  const requests: IncomingMessage[] = []
  const origin = await listen(createServer((req, res) => {
    requests.push(req)
    res.setHeader('set-cookie', 'test=example')
    if (req.url?.includes('/page-image')) res.writeHead(200, { 'content-type': 'image/png' }).end('image')
    else res.writeHead(req.url?.includes('/text-window') ? 409 : 200, {
      'content-type': 'application/json; charset=utf-8',
    }).end(JSON.stringify({ value: req.url }))
  }))
  type Handler = (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void>
  let relay!: Handler
  registerPublicViewer({ on: (_name: string, handler: Handler) => { relay = handler } } as never, origin)
  const base = await listen(createServer((req, res) => {
    void relay(req, res, async () => { res.writeHead(404).end() })
  })) + '/api/knowledge/viewer/documents/doc_1/'
  const view = await fetch(base + 'citation-view?chunkId=c&quote=a%20b', {
    headers: { cookie: 'test=profile', authorization: 'test' },
  })
  expect(view.status).toBe(200)
  expect(await view.json()).toEqual({ value: '/knowledge/documents/doc_1/citation-view?chunkId=c&quote=a%20b' })
  expect(view.headers.get('set-cookie')).toBeNull()
  expect(view.headers.get('cache-control')).toContain('no-store')
  expect(requests[0].headers.cookie).toBeUndefined()
  expect(requests[0].headers.authorization).toBeUndefined()
  const image = await fetch(base + 'page-image?page=2')
  expect(image.headers.get('content-type')).toBe('image/png')
  expect(await image.text()).toBe('image')
  const text = await fetch(base + 'text-window')
  expect(text.status).toBe(409)
  await text.text()
  expect((await fetch(base + 'raw')).status).toBe(404)
  expect((await fetch(base + 'text-window', { method: 'POST' })).status).toBe(404)
  expect(requests).toHaveLength(3)
})

it('waits for the chat role before mounting any KB clients', async () => {
  const profile = { researchOnly: false, bridge: { publicOrigin: 'http://127.0.0.1:5801', chatReaders: false } }
  const read = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(profile))
    .mockResolvedValueOnce(Response.json({ ...profile, bridge: { ...profile.bridge, publicOrigin: 'about:blank' } }))
  try {
    expect(await clientMode()).toEqual(profile)
    expect(read.mock.calls.map(([path]) => path)).toEqual(Array(2).fill('/api/knowledge/research-mode'))
    await expect(clientMode()).rejects.toThrow('Invalid knowledge origin')
  } finally { read.mockRestore() }
})

it('survives more than three startup 503s with bounded backoff and honors caller abort', async () => {
  const profile = { researchOnly: false }
  let calls = 0
  const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    calls++
    if (calls <= 4) return new Response(null, { status: 503 })
    return Response.json(profile)
  })
  try {
    expect(await clientMode()).toEqual(profile)
    expect(calls).toBe(5)
  } finally { read.mockRestore() }

  const abort = new AbortController()
  const slow = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }))
  try {
    setTimeout(() => abort.abort(new Error('disposed')), 50)
    await expect(clientMode(abort.signal)).rejects.toThrow('disposed')
  } finally { slow.mockRestore() }
})

it('relays inline HTML originals safely while still rejecting bare /raw', async () => {
  const origin = await listen(createServer((req, res) => {
    if (req.url?.includes('/raw?inline=1&ok=1')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>Safe</h1>')
    } else if (req.url?.includes('/raw?inline=1&pdf=1')) {
      res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.7')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    }
  }))
  type Handler = (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void>
  let relay!: Handler
  registerPublicViewer({ on: (_name: string, handler: Handler) => { relay = handler } } as never, origin)
  const base = await listen(createServer((req, res) => {
    void relay(req, res, async () => { res.writeHead(404).end() })
  })) + '/api/knowledge/viewer/documents/doc_1/'
  const html = await fetch(base + 'raw?inline=1&ok=1')
  expect(html.status).toBe(200)
  expect(html.headers.get('content-type')).toContain('text/html')
  expect(html.headers.get('content-security-policy')).toContain('sandbox')
  expect(await html.text()).toBe('<h1>Safe</h1>')
  expect((await fetch(base + 'raw?inline=1&pdf=1')).status).toBe(502)
  expect((await fetch(base + 'raw')).status).toBe(404)
})
