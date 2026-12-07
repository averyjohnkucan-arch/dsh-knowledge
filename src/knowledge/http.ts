/**
 * JSON HTTP surface for the knowledge service, served same-origin at
 * `/knowledge/*`. Every response uses `{ ok: true, value }` or
 * `{ ok: false, error: { code, message } }`.
 * @module dsh-knowledge/knowledge/http
 */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { KnowledgeService } from './index.js'

const MAX_BODY = 48 * 1024 * 1024 // 48 MiB (base64 upload headroom)

export function knowledgeRoute(service: KnowledgeService): WebRoute {
  return {
    kind: 'prefix',
    path: '/knowledge',
    handler: (req, res) => { void handle(service, req, res) },
  }
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function handle(service: KnowledgeService, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await service.whenReady()
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const segments = url.pathname.slice('/knowledge'.length).split('/').filter(Boolean).map(decodeURIComponent)
    const method = (req.method ?? 'GET').toUpperCase()
    const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(req)

    // ── auth ──────────────────────────────────────────────────────────────
    if (segments[0] === 'auth') {
      if (segments[1] === 'login' && method === 'POST') {
        return writeJson(res, 200, { ok: true, value: await service.login(req, res, body) })
      }
      if (segments[1] === 'logout' && method === 'POST') {
        return writeJson(res, 200, { ok: true, value: await service.logout(req, res) })
      }
      if (segments[1] === 'status' && method === 'GET') {
        return writeJson(res, 200, { ok: true, value: service.authStatus(req) })
      }
    }

    // ── status & stats ────────────────────────────────────────────────────
    if (segments.length === 1 && segments[0] === 'status' && method === 'GET') {
      return writeJson(res, 200, { ok: true, value: service.status(req) })
    }
    if (segments.length === 1 && segments[0] === 'stats' && method === 'GET') {
      service.requirePermission(req, 'settings')
      return writeJson(res, 200, { ok: true, value: service.stats() })
    }

    // ── settings ──────────────────────────────────────────────────────────
    if (segments.length === 1 && segments[0] === 'settings') {
      if (method === 'GET') {
        if (!service.bootstrapAllowed(req)) service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: service.settings() })
      }
      if (method === 'PATCH') {
        service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: await service.updateSettings(req, body) })
      }
    }

    // ── cross-base search ─────────────────────────────────────────────────
    if (segments.length === 1 && segments[0] === 'search' && method === 'POST') {
      return writeJson(res, 200, { ok: true, value: await service.search(req, '', body) })
    }

    // ── bases ─────────────────────────────────────────────────────────────
    if (segments[0] === 'bases') {
      if (segments.length === 1 && method === 'GET') {
        return writeJson(res, 200, { ok: true, value: service.listBases(req) })
      }
      if (segments.length === 1 && method === 'POST') {
        service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: await service.createBase(req, body) })
      }
      if (segments.length === 2 && method === 'DELETE') {
        service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: service.deleteBase(req, segments[1]!) })
      }
      if (segments.length === 2 && method === 'PATCH') {
        service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: service.updateBase(req, segments[1]!, body) })
      }
      if (segments.length === 3 && segments[2] === 'documents' && method === 'GET') {
        return writeJson(res, 200, { ok: true, value: await service.listDocuments(req, segments[1]!) })
      }
      if (segments.length === 3 && segments[2] === 'import' && method === 'POST') {
        service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: await service.importDocument(req, segments[1]!, body) })
      }
      if (segments.length === 3 && segments[2] === 'sync' && method === 'POST') {
        service.requirePermission(req, 'sync')
        return writeJson(res, 200, { ok: true, value: await service.syncBase(req, segments[1]!) })
      }
      if (segments.length === 3 && segments[2] === 'search' && method === 'POST') {
        return writeJson(res, 200, { ok: true, value: await service.search(req, segments[1]!, body) })
      }
    }

    // ── documents ─────────────────────────────────────────────────────────
    if (segments[0] === 'documents' && segments.length >= 2) {
      const documentId = segments[1]!
      if (segments.length === 2 && method === 'GET') {
        return writeJson(res, 200, { ok: true, value: await service.documentViewer(req, documentId) })
      }
      if (segments.length === 3 && segments[2] === 'raw' && method === 'GET') {
        return await service.sendRaw(req, res, documentId)
      }
      if (segments.length === 3 && segments[2] === 'markdown' && method === 'GET') {
        return await service.sendMarkdown(req, res, documentId)
      }
      if (segments.length === 3 && segments[2] === 'delete' && method === 'POST') {
        service.requirePermission(req, 'settings')
        return writeJson(res, 200, { ok: true, value: service.deleteDocument(req, documentId) })
      }
    }

    // ── sharepoint helpers ────────────────────────────────────────────────
    if (segments[0] === 'sharepoint' && segments[1] === 'resolve' && method === 'POST') {
      service.requirePermission(req, 'settings')
      return writeJson(res, 200, { ok: true, value: await service.resolveSharePoint(body) })
    }

    throw new HttpError(404, 'Not found')
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    writeJson(res, status, {
      ok: false,
      error: { code: status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'error', message: errorMessage(error) },
    })
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > MAX_BODY) throw new HttpError(413, 'Request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON')
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return out
}

export { HttpError }
