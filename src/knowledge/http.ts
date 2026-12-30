/**
 * JSON HTTP surface for the knowledge service, served on the same origin as
 * the browser panel at `/knowledge/*`. Responses use a uniform envelope:
 * `{ ok: true, value }` on success, `{ ok: false, error: { code, message } }`
 * on failure.
 * @module dsh-knowledge/knowledge/http
 */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { lookup } from 'node:dns/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP, SocketAddress } from 'node:net'
import { listingRevisions, sendStoredList } from './http-list-response.js'
import { normalizeHostname, withValidatedHost } from './net.js'
import { isBlockedUrlHost } from './url-host.js'
import type { KnowledgeService } from './index.js'
import { ConflictError, DirectorySourceError, DocumentChangedError, ExportCancelledError, InvalidRequestError, NotFoundError } from './service-errors.js'
export { InvalidRequestError } from './service-errors.js'
import { ProcessingPausedError } from './processing-gate.js'
import { StorageUnavailableError } from './store.js'
import { mimeTypeForFileName } from './parse.js'
import { originalContentType } from './text-encoding.js'
import type { ConfigOverrides } from './domain.js'
import { EvidenceRequestError } from './evidence.js'
import { DeploymentError } from './mineru-deployment-plan.js'
import { requireLocalManagement } from './mineru-management-security.js'
import { displayUrl } from './base-export.js'
import { isValidDocumentId, MAX_CITATION_PAGE_INDEX } from './citations.js'
import { OcrCapacityError } from './citation-ocr.js'
import { PdfViewBusyError } from './pdf-view-workers.js'
import { documentRevision } from './publication.js'
import { OcrInstallError } from './ocr3-release.js'
import { AuthError } from './auth/service.js'
import { chatReaderCookie, splitChatReaderEnabled } from './auth/chat-reader.js'
import {
  canConfigure,
  publicUser,
  sessionCookie,
  tokenFromCookie,
  type AuthStatus,
  type Permission,
  type SessionUser,
} from './auth/session.js'
import { OneDriveError } from './onedrive-graph.js'
import { ONE_DRIVE_CALLBACK, oneDriveCallback, oneDriveConfig } from './onedrive.js'
import type {
  AddFileDocumentRequest,
  AddFilesItem,
  AddFilesRequest,
  AddTextDocumentRequest,
  AuthMode,
  BaseConfig,
  BaseSummary,
  CreateBaseRequest,
  EmbeddingProvider,
  ImportUrlRequest,
  KnowledgeConfig,
  ProcessingStatus,
  SearchRequest,
  SharePointSource,
  SharePointSyncRun,
  UpdateBaseRequest,
} from './types.js'

/** Headroom for a base64 file upload plus envelope. */
const MAX_BODY_BYTES = 32 * 1024 * 1024
/** Default JSON body ceiling for non-upload routes. */
const JSON_BODY_BYTES = 1024 * 1024
/** Auth routes are unauthenticated; keep their request body strictly bounded. */
const AUTH_BODY_BYTES = 16 * 1024
const SECRET_MASK_SENTINEL = '********'

const ALL_SECRET_CONFIG_KEYS = [
  ['sharepointClientSecret', 'hasSharepointClientSecret'],
  ['embeddingApiKey', 'hasEmbeddingApiKey'],
  ['rerankApiKey', 'hasRerankApiKey'],
  ['mineruApiKey', 'hasMineruApiKey'],
  ['mineruLocalApiKey', 'hasMineruLocalApiKey'],
  ['imageCaptionApiKey', 'hasImageCaptionApiKey'],
  ['notificationWebhookUrl', 'hasNotificationWebhookUrl'],
  ['evidenceVerifierApiKey', 'hasEvidenceVerifierApiKey'],
] as const

const BASE_REDACT_URL_KEYS = [
  'embeddingBaseUrl',
  'rerankBaseUrl',
  'mineruApiHost',
  'mineruLocalUrl',
  'imageCaptionBaseUrl',
] as const

const BASE_SECRET_KEYS = [
  'embeddingApiKey',
  'rerankApiKey',
  'mineruApiKey',
  'mineruLocalApiKey',
  'imageCaptionApiKey',
] as const

export function knowledgeRoute(service: KnowledgeService): WebRoute {
  return {
    kind: 'prefix',
    path: '/knowledge',
    handler: (req, res) => { void handleRequest(service, req, res) },
  }
}

async function handleRequest(service: KnowledgeService, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Capture peer socket identity synchronously before any `await` so a
  // remote client cannot clear `req.socket.remoteAddress` via an immediate TCP RST.
  const hasSocket = req.socket !== undefined
  const peerAddress = req.socket?.remoteAddress
  let requestAbort: AbortController | undefined
  const abortRequest = (): void => requestAbort?.abort()
  try {
    await service.whenReady()
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const pathname = url.pathname
    const rel = pathname.slice('/knowledge'.length)
    // Decode path segments so an encoded id (`%2F` in a filename, UTF-8 ids)
    // resolves to the same string the JSON API uses. A decoded segment is
    // never used as a filesystem path — only as a store key.
    const segments = rel.split('/').filter(Boolean).map(segment => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    const method = (req.method ?? 'GET').toUpperCase()
    const mode = authModeOf(service)

    // `authMode: none` has no credential to distinguish a trusted-local panel
    // from a hostile page. Reject non-loopback peers, proxy forwarding headers,
    // foreign Host headers (DNS rebinding), and cross-site/cross-origin browser
    // metadata on EVERY request in `none` mode, and enforce Origin/Sec-Fetch-Site
    // CSRF checks on all non-GET/HEAD requests in every auth mode.
    if (mode === 'none') {
      requireTrustedKnowledgeRequest(req, hasSocket, peerAddress)
      requireTrustedOriginAndFetchSite(req, service)
    } else if (method !== 'GET' && method !== 'HEAD') {
      requireTrustedOriginAndFetchSite(req, service)
    }

    // Delegated OneDrive OAuth redirect callback (returns strict CSP nonce HTML).
    if (method === 'GET' && pathname === ONE_DRIVE_CALLBACK && mode !== 'none' && oneDriveConfig()) {
      const { html, nonce } = oneDriveCallback()
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      })
      res.end(html)
      return
    }

    // Public authentication endpoints (/knowledge/auth/*).
    if (segments[0] === 'auth') {
      const rawPath = (req.url ?? '').split('?')[0]
      if (url.hash !== '' || rawPath !== '/knowledge/' + segments.join('/')) {
        throw new InvalidRequestError('Invalid authentication path')
      }
      const authBody = method === 'GET' ? undefined : await readJson(req, AUTH_BODY_BYTES)
      await handleAuth(service, req, res, method, segments, authBody ?? {}, peerAddress)
      return
    }

    // Authenticate and authorize when opt-in auth mode is enabled ('local' | 'ad').
    let user: SessionUser | undefined
    if (mode !== 'none') {
      user = service.auth?.authenticate?.(req)
      if (user === undefined) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
      const required = requiredPermission(method, segments)
      if (required !== undefined) {
        const allowed = Array.isArray(required) ? required : [required]
        if (!allowed.some(permission => user!.permissions.includes(permission))) {
          const label = allowed.map(permission => `"${permission}"`).join(' or ')
          throw new AuthError(403, 'forbidden', `Your account lacks the ${label} permission`)
        }
      }
    }

    if (segments[0] === 'processors' && segments[1] === 'managed') requireLocalManagement(req, service.managementBindHost)

    if (method === 'GET' && segments.length === 3 && segments[0] === 'bases' && segments[2] === 'documents') {
      if (res.destroyed) return
      if (mode !== 'none' && service.listDocumentsFor) {
        const docs = await service.listDocumentsFor(user, segments[1], service.auth?.requestSignal?.(req))
        await sendStoredList(res, docs, req.headers['accept-encoding'])
        return
      }
      const condition = req.headers['if-none-match']
      const listing = service.documentListing?.(segments[1], listingRevisions(condition))
        ?? { documents: service.listDocuments(segments[1]) }
      await sendStoredList(res, condition?.trim() === '*' ? undefined : listing.documents,
        req.headers['accept-encoding'], listing.revision)
      return
    }

    const body = method === 'GET' ? undefined : await readJson(req, bodyLimitFor(segments))
    // A completed POST body closes the request stream even on success.
    // Watch the response instead. Never cancel a write on client disconnect.
    if ((method === 'POST' && (segments[0] === 'search' || segments[0] === 'chat-view'))
      || segments[0] === 'onedrive'
      || (method === 'GET' && segments[0] === 'documents' && segments.length === 3
        && (segments[2] === 'citation-view' || segments[2] === 'text-window' || segments[2] === 'page-image'))) {
      if (res.destroyed) return
      requestAbort = new AbortController()
      res.once('close', abortRequest)
    }
    const sessionSignal = mode !== 'none' ? service.auth?.requestSignal?.(req) : undefined
    const effectiveSignal = requestAbort?.signal && sessionSignal
      ? AbortSignal.any([requestAbort.signal, sessionSignal])
      : requestAbort?.signal ?? sessionSignal
    const value = await route(service, method, segments, body ?? {}, url.searchParams, effectiveSignal, user, mode)
    if (res.destroyed) return
    if (value === undefined) {
      writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `no route for ${method} ${pathname}` } })
      return
    }
    if (isRawDownload(value)) {
      const { bytes, fileName, mimeType, inline } = value
      const resolvedMime = mimeTypeForFileName(fileName, mimeType) ?? 'application/octet-stream'
      res.writeHead(200, {
        'content-type': originalContentType(resolvedMime, bytes),
        'content-disposition': inline === true
          ? `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
          : `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'content-length': String(bytes.byteLength),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-security-policy': "sandbox; default-src 'none'",
      })
      res.end(Buffer.from(bytes))
      return
    }
    // Do not negotiate compression on settings, echoed requests, errors,
    // raw downloads or any other route which may combine secrets with input.
    if (method === 'GET' && segments.length === 3 && Array.isArray(value) &&
        segments[0] === 'documents' && segments[2] === 'chunks') {
      await sendStoredList(res, value, req.headers['accept-encoding'])
      return
    }
    writeJson(res, 200, { ok: true, value })
  } catch (error) {
    if (res.destroyed || res.writableEnded) return
    // Once a streamed success has started, a second JSON envelope would
    // corrupt it. A closed socket tells the caller to discard the fragment.
    if (res.headersSent) { res.destroy(); return }
    if (error instanceof PdfViewBusyError) {
      res.setHeader('Retry-After', '1')
      writeJson(res, 503, { ok: false, error: { code: 'pdf_busy', message: error.message } })
      return
    }
    if (error instanceof SourceUnavailableError || error instanceof DocumentChangedError) {
      writeSourceUnavailable(req, res, error instanceof DocumentChangedError ? error : undefined)
      return
    }
    if (error instanceof OcrCapacityError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof AuthError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof OneDriveError) {
      writeJson(res, error.status === 401 ? 409 : error.status,
        { ok: false, error: { code: 'onedrive', message: error.message } })
      return
    }
    if (error instanceof DeploymentError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof OcrInstallError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof EvidenceRequestError) {
      writeJson(res, error.code === 'not_found' ? 404 : 400, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof ProcessingPausedError || error instanceof ExportCancelledError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    // Same-name conflicts surface as 409 so callers can re-submit with a
    // conflict strategy instead of treating the import as a server error.
    if (error instanceof ConflictError) {
      writeJson(res, 409, { ok: false, error: { code: 'conflict', message: error.message } })
      return
    }
    // A named entity that does not exist is a caller mistake, not a server
    // failure: 404 keeps it distinct from the 5xx bucket (and from the empty
    // success a filtered summary would have produced).
    if (error instanceof NotFoundError) {
      writeJson(res, 404, { ok: false, error: { code: 'not_found', message: error.message } })
      return
    }
    if (error instanceof DirectorySourceError) {
      writeJson(res, 409, {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      })
      return
    }
    if (error instanceof StorageUnavailableError) {
      // The durable backend exists but could not be opened. Answer 503 with the
      // real cause so a caller never reads this as "the library is empty".
      writeJson(res, 503, { ok: false, error: { code: 'storage_unavailable', message: error.message } })
      return
    }
    if (error instanceof InvalidRequestError) {
      writeJson(res, 400, { ok: false, error: { code: 'invalid_request', message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'error', message } })
  } finally {
    if (requestAbort) res.off('close', abortRequest)
  }
}

/** Marker for a binary download response (the raw-file route). */
interface RawDownload {
  rawDownload: true
  bytes: Uint8Array
  fileName: string
  mimeType?: string
  /** Serve with `Content-Disposition: inline` for in-panel embedding. */
  inline?: boolean
}

function isRawDownload(value: unknown): value is RawDownload {
  return typeof value === 'object' && value !== null && (value as RawDownload).rawDownload === true
}

async function route(
  service: KnowledgeService,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  query: URLSearchParams,
  searchSignal?: AbortSignal,
  user?: SessionUser,
  authMode: AuthMode = 'none',
): Promise<unknown | undefined> {
  // /onedrive/* — delegated OneDrive connector (requires an authenticated session)
  if (segments[0] === 'onedrive' && segments.length === 2) {
    const action = segments[1]
    if (authMode === 'none') {
      if (action === 'status' && method === 'GET') return { enabled: false, phase: 'idle' }
      if (method === 'POST' && ['start', 'complete', 'preview', 'bind', 'sync', 'disconnect'].includes(action)) {
        throw new OneDriveError(403, 'A signed-in Knowledge session and OneDrive configuration are required.')
      }
      return undefined
    }
    const actor = user ?? service.auth?.authenticate?.({ headers: {} })
    if (!actor) throw new AuthError(401, 'unauthorized', 'Sign in to continue')
    const signal = searchSignal ?? new AbortController().signal
    if (action === 'status' && method === 'GET') return service.oneDrive.status(actor)
    if (method === 'POST') {
      if (action === 'start') {
        const sessionSignal = service.auth.sessionSignal(actor)
        return service.oneDrive.start(actor, sessionSignal, signal)
      }
      if (action === 'complete') return service.oneDrive.complete(actor, body.callback, signal)
      if (action === 'preview') return service.oneDrive.preview(actor, body.path, signal)
      if (action === 'bind') return service.oneDrive.bind(actor, signal)
      if (action === 'sync') return service.syncOneDrive(actor, signal)
      if (action === 'disconnect') return service.oneDrive.disconnect(actor)
    }
    return undefined
  }

  // /sharepoint/resolve
  if (segments[0] === 'sharepoint' && segments[1] === 'resolve' && segments.length === 2 && method === 'POST') {
    if (typeof body.target !== 'string' || body.target.trim() === '') {
      throw new InvalidRequestError('sharepoint resolve requires a non-empty "target"')
    }
    return service.resolveSharePoint(body.target)
  }

  // /admin/users and /admin/auth-events
  if (segments[0] === 'admin') {
    if (segments[1] === 'users') {
      if (segments.length === 2 && method === 'GET') return service.listManagedUsers()
      if (segments.length === 3 && method === 'PUT') {
        const userId = segments[2]!.trim()
        if (!userId) throw new InvalidRequestError('userId is required')
        if (body.disabled !== undefined && typeof body.disabled !== 'boolean') {
          throw new InvalidRequestError('disabled must be a boolean')
        }
        if (body.storageLimitBytes !== undefined && body.storageLimitBytes !== null
          && (!Number.isSafeInteger(body.storageLimitBytes) || (body.storageLimitBytes as number) < 0)) {
          throw new InvalidRequestError('storageLimitBytes must be a non-negative integer or null')
        }
        return service.setManagedUser(userId, {
          ...(body.disabled !== undefined ? { disabled: body.disabled as boolean } : {}),
          ...(body.storageLimitBytes !== undefined ? { storageLimitBytes: body.storageLimitBytes as number | null } : {}),
        }, user)
      }
    }
    if (segments[1] === 'auth-events' && segments.length === 2 && method === 'GET') {
      return service.listAuthEvents(strictIntQuery(query, 'limit', 1, 1000) ?? 100)
    }
    return undefined
  }

  // /config
  if (segments[0] === 'processors' && segments[1] === 'managed' && segments.length === 3) {
    const action = segments[2]
    if (action === 'status' && method === 'GET') return service.mineruDeployment.status()
    if (method === 'POST') {
      if (action === 'python') {
        if (body.executable !== undefined && typeof body.executable !== 'string') throw new InvalidRequestError('executable must be a Python path')
        return service.mineruDeployment.pythonEnvironments(body.executable as string | undefined)
      }
      if (action === 'prepare') {
        if (typeof body.planId !== 'string' || body.confirm !== true) throw new InvalidRequestError('planId and explicit confirm:true are required')
        return service.mineruDeployment.prepare(body.planId)
      }
      if (action === 'cancel') return service.mineruDeployment.cancel()
      if (action === 'start') return service.mineruDeployment.start()
      if (action === 'stop') return service.mineruDeployment.stop()
      if (action === 'use') {
        await service.setConfig({ ...service.mineruDeployment.connection(), documentProcessorProvider: 'mineru-local', mineruTier: 'basic' })
        return { applied: true }
      }
    }
  }
  if (segments.join('/') === 'processors/managed/plan' && method === 'POST') {
    if (typeof body.root !== 'string' || (body.existingModels !== undefined && typeof body.existingModels !== 'string')) throw new InvalidRequestError('root and existingModels must be directory paths')
    if (body.pythonExecutable !== undefined && typeof body.pythonExecutable !== 'string') throw new InvalidRequestError('pythonExecutable must be a Python path')
    const config = service.getConfig()
    return service.mineruDeployment.preflight({ root: body.root, existingModels: body.existingModels as string | undefined, pythonExecutable: body.pythonExecutable as string | undefined, hfEndpoint: config.hfEndpoint, pythonIndexUrl: config.mineruPythonIndexUrl })
  }
  if (segments[0] === 'config') {
    if (method === 'GET') return maskConfigForHttp(service.getConfig(), authMode)
    if (method === 'PUT') {
      if (body.vectorIndex !== undefined && body.vectorIndex !== 'exact' && body.vectorIndex !== 'int8' && body.vectorIndex !== 'compact') {
        throw new InvalidRequestError('vectorIndex must be exact, compact or int8')
      }
      if (body.researchPlacement !== undefined && body.researchPlacement !== 'indexer' && body.researchPlacement !== 'harness') {
        throw new InvalidRequestError('researchPlacement must be indexer or harness')
      }
      if (body.researchDisconnectSeconds !== undefined && (typeof body.researchDisconnectSeconds !== 'number'
        || !Number.isInteger(body.researchDisconnectSeconds) || body.researchDisconnectSeconds < 0 || body.researchDisconnectSeconds > 300)) {
        throw new InvalidRequestError('researchDisconnectSeconds must be an integer from 0 to 300')
      }
      if (body.collapseWorking !== undefined && typeof body.collapseWorking !== 'boolean') {
        throw new InvalidRequestError('collapseWorking must be a boolean')
      }
      const sanitized = sanitizeConfigWrite(body, authMode)
      const updated = await service.setConfig(sanitized as ConfigOverrides)
      return maskConfigForHttp(updated, authMode)
    }
    return undefined
  }

  if (segments[0] === 'embeddings') {
    if (segments[1] === 'status' && segments.length === 2 && method === 'GET') {
      const status = service.embeddingStatus()
      if (authMode === 'none' || user?.permissions.includes('settings') === true) return status
      return {
        ...status,
        modelDir: undefined,
        lanes: status.lanes?.map(
          ({ modelDir: _path, runtime: _runtime, lastError: _error, blockedReason: _reason, ...publicLane }) => publicLane,
        ),
      }
    }
    if (segments[1] === 'main-gpu' && segments.length === 2 && method === 'POST') {
      if (typeof body.allowed !== 'boolean') throw new InvalidRequestError('allowed must be a boolean')
      return service.setEmbeddingMainGpuAllowed(body.allowed)
    }
    if (segments[1] === 'interactive' && segments.length === 2 && method === 'POST') {
      if (typeof body.active !== 'boolean') throw new InvalidRequestError('active must be a boolean')
      return body.active ? service.beginInteractiveEmbedding() : service.endInteractiveEmbedding()
    }
    return undefined
  }

  if (segments[0] === 'usage' && segments[1] === 'research-totals' && segments.length === 2 && method === 'GET') {
    return service.researchJournal?.researchTotals() ?? []
  }

  if (segments[0] === 'usage' && segments[1] === 'research' && segments.length === 2 && method === 'GET') {
    const requestedUserId = query.get('userId')
    const isAdmin = user?.permissions.includes('policy') === true || user?.permissions.includes('settings') === true
    const userId = authMode !== 'none' && !isAdmin
      ? (requestedUserId === null || requestedUserId === '' ? user?.id ?? null : requestedUserId)
      : requestedUserId
    if (authMode !== 'none' && !isAdmin && userId !== user?.id) {
      throw new AuthError(403, 'forbidden', 'You may only view your own research usage')
    }
    const before = query.get('before') ?? undefined
    if (!userId || userId.length > 512 || (before !== undefined && !/^[a-f0-9]{64}$/.test(before))) {
      throw new InvalidRequestError('Provide a user ID and a valid research cursor.')
    }
    return service.researchJournal?.researchRuns(userId, before) ?? { items: [] }
  }

  if (segments[0] === 'chat-view' && segments.length === 1 && method === 'POST') {
    await service.chatPresence.observe(body, user?.id ?? null, searchSignal ?? new AbortController().signal)
    return { ok: true }
  }

  if (segments[0] === 'processors' && segments[1] === 'check' && segments.length === 2 && method === 'POST') {
    if (body.baseId !== undefined && typeof body.baseId !== 'string') throw new InvalidRequestError('baseId must be a string')
    return service.checkProcessor(body.baseId as string | undefined)
  }

  // /knowledge-toggle (invocation on/off + pinned base scope)
  if (segments[0] === 'knowledge-toggle') {
    if (method === 'GET') {
      return { enabled: service.isEnabled(), enabledBaseIds: service.getEnabledBaseIds() }
    }
    if (method === 'PUT') {
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new InvalidRequestError('enabled must be a boolean')
      const enabledBaseIds = optionalStringList(body.enabledBaseIds, 'enabledBaseIds')
      await service.setInvocationSettings({ enabled: body.enabled, enabledBaseIds })
      return { enabled: service.isEnabled(), enabledBaseIds: service.getEnabledBaseIds() }
    }
    return undefined
  }

  // /groups
  if (segments[0] === 'groups') {
    if (method === 'GET') return service.listGroups()
    if (method === 'POST') return service.createGroup(typeof body.name === 'string' ? body.name : '')
    if (method === 'PATCH') {
      return service.renameGroup(
        typeof body.from === 'string' ? body.from : '',
        typeof body.to === 'string' ? body.to : '',
      )
    }
    if (method === 'DELETE') {
      return service.deleteGroup(typeof body.name === 'string' ? body.name : '').then(() => ({ deleted: true }))
    }
    return undefined
  }

  // /stats
  if (segments[0] === 'stats' && method === 'GET') {
    return authMode !== 'none' && service.statsFor
      ? service.statsFor(user, undefined, searchSignal)
      : service.stats()
  }

  // /local-model-status?model=...
  if (segments[0] === 'local-model-status' && method === 'GET') {
    const status = await service.getLocalModelStatus(query.get('model') ?? undefined)
    if (authMode !== 'none' && user?.permissions.includes('settings') !== true
      && (status.status === 'error' || status.runtimeState === 'error')) {
      return { ...status, message: '' }
    }
    return status
  }

  // /probe-embedding-dimensions — embed one probe text and return the vector
  // width (Cherry's dimension probe, run before a config save).
  if (segments[0] === 'probe-embedding-dimensions' && method === 'POST') {
    return withModelEndpoint(body.baseUrl, authMode === 'none' ? undefined : user, authMode, endpoint =>
      service.probeEmbeddingDimensions({
        ...(typeof body.provider === 'string' ? { provider: body.provider as EmbeddingProvider } : {}),
        ...(typeof body.baseUrl === 'string' ? { baseUrl: endpoint } : {}),
        ...(typeof body.model === 'string' ? { model: body.model } : {}),
        ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
      }))
  }

  // /local-models (list) and /local-models/download|remove|cancel?model=...
  if (segments[0] === 'local-models') {
    if (segments[1] === 'cache-directory' && segments.length === 2 && method === 'POST') {
      if (body.path !== undefined && typeof body.path !== 'string') throw new InvalidRequestError('path must be a directory path string')
      return service.prepareLocalModelCacheDirectory(body.path as string | undefined)
    }
    if (method === 'GET') return service.listLocalModels()
    if (segments[1] === 'custom' && method === 'POST') {
      return service.registerCustomLocalReranker(typeof body.id === 'string' ? body.id : '')
    }
    if (segments[1] === 'self-test' && method === 'POST') {
      return service.selfTestLocalModel(typeof body.id === 'string' ? body.id : '')
    }
    if (segments[1] === 'download' && method === 'POST') {
      return service.downloadLocalModel(query.get('model') ?? '')
    }
    if (segments[1] === 'cancel' && method === 'POST') {
      return service.cancelLocalModel(query.get('model') ?? '')
    }
    if (segments[1] === 'remove' && method === 'DELETE') {
      return service.deleteLocalModel(query.get('model') ?? '')
    }
    if (segments[1] === 'migrate' && method === 'POST') {
      return service.migrateLocalModels(typeof body.to === 'string' ? body.to : '')
    }
    return undefined
  }

  // /ocr/install-status, /ocr/install, /ocr/install/cancel, /ocr/remove —
  // managed OvisOCR3 installation (strictly opt-in alongside /local-ocr).
  if (segments[0] === 'ocr') {
    if (segments.length === 2 && segments[1] === 'install-status' && method === 'GET') return service.getOcrInstallStatus()
    if (segments.length === 2 && segments[1] === 'install' && method === 'POST') return service.startOcrInstall()
    if (segments.length === 3 && segments[1] === 'install' && segments[2] === 'cancel' && method === 'POST') return service.cancelOcrInstall()
    if (segments.length === 2 && segments[1] === 'remove' && method === 'DELETE') {
      const { root, revision } = body
      if (typeof root !== 'string' || !root || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
        throw new InvalidRequestError('Provide the root and revision from the reviewed OCR installation status')
      }
      return service.removeOcrInstall({ root, revision })
    }
    return undefined
  }

  // /local-ocr (status/download/remove) — scanned-PDF OCR models
  if (segments[0] === 'local-ocr') {
    if (method === 'GET' && segments.length === 1) return service.getOcrStatus()
    if (segments[1] === 'download' && method === 'POST') return service.downloadOcr()
    if (segments[1] === 'remove' && method === 'DELETE') return service.deleteOcr()
    return undefined
  }

  // /local-ollama (pull/tags/status) — Ollama model management
  if (segments[0] === 'local-ollama') {
    if (segments[1] === 'tags' && method === 'GET') {
      return withModelEndpoint(query.get('baseUrl') ?? '', authMode === 'none' ? undefined : user, authMode, async endpoint => ({
        models: await service.listOllamaModels(endpoint),
      }))
    }
    if (segments[1] === 'pull' && method === 'POST') {
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (model === '') throw new InvalidRequestError('ollama model name is empty')
      return withModelEndpoint(body.baseUrl, authMode === 'none' ? undefined : user, authMode, endpoint => {
        // Fire-and-forget with status polling (same posture as local models).
        void service.pullOllamaModel(model, endpoint).catch(() => {})
        return { started: true }
      })
    }
    if (segments[1] === 'pull' && method === 'DELETE') {
      const model = query.get('model') ?? ''
      if (model === '') throw new InvalidRequestError('ollama model name is empty')
      service.cancelOllamaPull(model)
      return { cancelled: true }
    }
    if (segments[1] === 'delete' && method === 'DELETE') {
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      if (model === '') throw new InvalidRequestError('ollama model name is empty')
      return withModelEndpoint(body.baseUrl, authMode === 'none' ? undefined : user, authMode, async endpoint => {
        await service.deleteOllamaModel(model, endpoint)
        return { deleted: true }
      })
    }
    if (segments[1] === 'status' && method === 'GET') {
      return service.getOllamaPullStatus(query.get('model') ?? '')
    }
    if (segments[1] === 'pulls' && method === 'GET') {
      return { pulls: service.activeOllamaPulls() }
    }
    return undefined
  }

  // /model-suggestions
  if (segments[0] === 'model-suggestions' && method === 'GET') {
    return service.modelSuggestions()
  }

  const receiptOwner = (kind: string): string => JSON.stringify([kind, user?.id ?? 'public'])

  // /maintenance/:id and /operations/:id — caller-scoped receipt polling.
  if ((segments[0] === 'maintenance' || segments[0] === 'operations') && segments.length === 2 && method === 'GET') {
    return service.maintenance.get(receiptOwner(segments[0]), segments[1]!) ?? { state: 'unknown' }
  }

  // /processing (status, pause, resume)
  if (segments[0] === 'processing') {
    if (segments.length === 1 && method === 'GET') {
      return redactProcessingStatusForUser(service.processingStatus(), user, authMode)
    }
    if (segments.length === 2 && segments[1] === 'pause' && method === 'POST') return service.pauseAllProcessing()
    if (segments.length === 2 && segments[1] === 'resume' && method === 'POST') return service.resumeAllProcessing()
    return undefined
  }

  // /pipeline?baseId=...
  if (segments[0] === 'pipeline' && segments.length === 1 && method === 'GET') {
    const baseId = query.get('baseId')
    if (baseId === null || baseId === '') throw new InvalidRequestError('pipeline requires a baseId query parameter')
    if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal)) {
      throw new NotFoundError(`knowledge base not found: ${baseId}`)
    }
    const snapshot = service.pipelineSnapshot(baseId)
    if (authMode === 'none') return snapshot
    const isAdmin = user?.permissions.includes('settings') === true
    const hasSync = user?.permissions.includes('sync') === true
    const processing = redactProcessingStatusForUser(snapshot.processing, user, authMode)
    let active = snapshot.active
    if (active.length > 0 && service.filterDocumentIds) {
      const allowed = await service.filterDocumentIds(user, active.map(item => item.documentId), searchSignal)
      active = active.filter(item => allowed.has(item.documentId))
    }
    const fullAccess = isAdmin && (service.hasFullBaseAccess ? await service.hasFullBaseAccess(user, baseId, searchSignal) : true)
    const baseCanRepair = (snapshot.embedding as { canRepair?: boolean }).canRepair ?? true
    const embedding = { ...snapshot.embedding, canRepair: Boolean(baseCanRepair && hasSync) }
    if (fullAccess) return { ...snapshot, processing, embedding, active }
    const redactSyncImport = <T extends { current: string; errors: unknown[]; warnings?: unknown }>(job: T | null) => {
      if (job === null) return null
      const { warnings: _w, ...rest } = job
      return { ...rest, current: safePathBasename(job.current), errors: [] }
    }
    const redactPrivateJob = <T extends { current: string; errors: unknown[]; warnings?: unknown; jobId?: string }>(job: T | null, keepJobId: boolean) => {
      if (job === null) return null
      const { warnings: _w, jobId, ...rest } = job
      return { ...rest, ...(keepJobId && jobId !== undefined ? { jobId } : {}), current: '', errors: [] }
    }
    if (isAdmin) {
      return {
        ...snapshot,
        processing,
        import: snapshot.import,
        reindex: redactPrivateJob(snapshot.reindex, hasSync),
        embedding,
        active,
      }
    }
    if (hasSync) {
      return {
        ...snapshot,
        processing,
        import: redactSyncImport(snapshot.import),
        reindex: redactPrivateJob(snapshot.reindex, true),
        embedding,
        active,
      }
    }
    return {
      ...snapshot,
      processing,
      import: redactPrivateJob(snapshot.import, false),
      reindex: redactPrivateJob(snapshot.reindex, false),
      embedding,
      active,
    }
  }

  // /notifications and /notifications/:id/read
  if (segments[0] === 'notifications') {
    const noticeOwner = user?.id ?? 'public'
    if (segments.length === 1 && method === 'GET') return service.notifications(noticeOwner)
    if (segments.length === 3 && segments[2] === 'read' && method === 'POST') {
      service.markNotificationRead(segments[1]!, noticeOwner)
      return { read: true }
    }
    return undefined
  }

  // /indexing-status
  if (segments[0] === 'indexing-status' && method === 'GET') {
    const entries = service.indexingStatus()
    if (authMode === 'none' || entries.length === 0) return entries
    const baseAccess = new Map<string, boolean>()
    const inAllowedBase: typeof entries = []
    for (const entry of entries) {
      let ok = baseAccess.get(entry.baseId)
      if (ok === undefined) {
        ok = service.canAccessBase ? await service.canAccessBase(user, entry.baseId, searchSignal) : true
        baseAccess.set(entry.baseId, ok)
      }
      if (ok) inAllowedBase.push(entry)
    }
    if (inAllowedBase.length === 0 || !service.filterDocumentIds) return inAllowedBase
    const allowedDocs = await service.filterDocumentIds(user, inAllowedBase.map(entry => entry.docId), searchSignal)
    return inAllowedBase.filter(entry => allowedDocs.has(entry.docId))
  }

  // /import-directory/:jobId (status) and /import-directory/:jobId/cancel
  if (segments[0] === 'import-directory' && segments.length >= 2) {
    const jobId = segments[1]
    const job = service.directoryImportStatus(jobId)
    if (authMode !== 'none') {
      if (!job || (service.canAccessBase && !await service.canAccessBase(user, job.baseId, searchSignal))) {
        throw new NotFoundError(`import job not found: ${jobId}`)
      }
    }
    if (method === 'GET') {
      if (job && authMode !== 'none' && user?.permissions.includes('settings') !== true) {
        return redactJobForNonAdmin(job)
      }
      return job
    }
    if (segments[2] === 'cancel' && method === 'POST') {
      service.cancelDirectoryImport(jobId)
      return { cancelled: true }
    }
    return undefined
  }

  // /reindex/:jobId (status) and /reindex/:jobId/cancel
  if (segments[0] === 'reindex' && segments.length >= 2) {
    const jobId = segments[1]
    const job = service.reindexJobStatus(jobId)
    if (authMode !== 'none') {
      if (!job || (service.canAccessBase && !await service.canAccessBase(user, job.baseId, searchSignal))) {
        throw new NotFoundError(`reindex job not found: ${jobId}`)
      }
    }
    if (method === 'GET') {
      if (job && authMode !== 'none') {
        const fullAccess = user?.permissions.includes('settings') === true
          && (service.hasFullBaseAccess ? await service.hasFullBaseAccess(user, job.baseId, searchSignal) : true)
        if (!fullAccess) {
          const { warnings: _w, ...rest } = job as typeof job & { warnings?: unknown }
          return { ...rest, current: '', errors: [] }
        }
      }
      return job
    }
    if (segments[2] === 'cancel' && method === 'POST') {
      service.cancelReindexJob(jobId)
      return { cancelled: true }
    }
    return undefined
  }

  // /bases
  if (segments[0] === 'bases') {
    if (segments.length === 1) {
      if (method === 'GET') {
        const list = authMode !== 'none' && service.listBasesFor
          ? await service.listBasesFor(user, undefined, searchSignal)
          : service.listBases()
        return authMode !== 'none' ? redactBasesForUser(list, user) : list
      }
      if (method === 'POST') {
        // Validate the two fields the service dereferences immediately: without
        // this, `{}` produced an internal `Cannot read properties of undefined`
        // TypeError reported as a 500 server fault.
        if (typeof body.name !== 'string' || body.name.trim() === '') {
          throw new InvalidRequestError('createBase requires a non-empty "name"')
        }
        if (body.config !== undefined && (typeof body.config !== 'object' || body.config === null || Array.isArray(body.config))) {
          throw new InvalidRequestError('base config must be a JSON object')
        }
        return service.createBase(body as unknown as CreateBaseRequest)
      }
      return undefined
    }
    const baseId = segments[1]
    if (segments.length === 4 && segments[2] === 'sharepoint') {
      if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal)) {
        throw new NotFoundError(`knowledge base not found: ${baseId}`)
      }
      if (segments[3] === 'status' && method === 'GET') {
        const status = service.sharePointStatus(baseId)
        if (authMode !== 'none' && user?.permissions.includes('settings') !== true) {
          const safeLastSync = redactSharePointSyncRun(status.lastSync)
          return {
            ...status,
            ...(status.source !== undefined ? { source: redactSharePointSourceForUser(status.source) } : {}),
            ...(safeLastSync !== undefined ? { lastSync: safeLastSync } : {}),
          }
        }
        return status
      }
      if (segments[3] === 'sync' && method === 'POST') return service.syncSharePointBase(baseId)
      return undefined
    }
    if (segments.length === 2) {
      if (method === 'PATCH' && body.config !== undefined && (typeof body.config !== 'object' || body.config === null || Array.isArray(body.config))) {
        throw new InvalidRequestError('base config must be a JSON object')
      }
      const actor = authMode !== 'none' ? (user ?? null) : undefined
      if (method === 'PATCH') return service.renameBase(baseId, body as unknown as UpdateBaseRequest, actor, searchSignal)
      if (method === 'DELETE') return service.deleteBase(baseId, actor, searchSignal).then(() => ({ deleted: true }))
      return undefined
    }
    if (segments.length === 4 && segments[2] === 'export' && method === 'POST') {
      if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal, true)) {
        throw new NotFoundError(`knowledge base not found: ${baseId}`)
      }
      if (segments[3] === 'cancel') return service.cancelBaseExport(baseId, body.exportId)
      if (segments[3] === 'estimate') return service.estimateBaseExport(baseId, searchSignal, authMode !== 'none' ? (user ?? null) : null)
      return undefined
    }
    if (segments.length === 3) {
      if (authMode !== 'none' && service.canAccessBase && !await service.canAccessBase(user, baseId, searchSignal, true)) {
        throw new NotFoundError(`knowledge base not found: ${baseId}`)
      }
      if (segments[2] === 'stats' && method === 'GET') {
        return authMode !== 'none' && service.statsFor
          ? service.statsFor(user, baseId, searchSignal)
          : service.stats(baseId)
      }
      if (segments[2] === 'export' && method === 'POST') {
        if (typeof body.directory !== 'string') throw new InvalidRequestError('Select an export directory')
        if (body.exportId !== undefined && typeof body.exportId !== 'string') throw new InvalidRequestError('Invalid export ID')
        const exportId = body.exportId as string | undefined
        const actor = authMode !== 'none' ? (user ?? null) : null
        const runExport = () => service.exportBase(baseId, body.directory as string, searchSignal, exportId, actor)
        if (typeof body.operationId === 'string') {
          if (!/^[a-zA-Z0-9_-]{16,80}$/.test(body.operationId)) throw new InvalidRequestError('Invalid operation ID')
          const owner = receiptOwner('operations')
          if (service.maintenance.get(owner, body.operationId)) throw new ConflictError('Operation ID already in use')
          return service.maintenance.run(owner, body.operationId, runExport, 'export')
        }
        return runExport()
      }
      if (segments[2] === 'document-page' && method === 'GET') {
        const pageRequest = {
          parent: query.get('parent') ?? undefined, query: query.get('query') ?? '',
          page: strictIntQuery(query, 'page', 0, Number.MAX_SAFE_INTEGER) ?? 0,
          size: strictIntQuery(query, 'size', 1, 100) ?? 100,
        }
        return authMode !== 'none' && service.documentPageFor
          ? service.documentPageFor(user, baseId, pageRequest, searchSignal)
          : service.documentPage(baseId, pageRequest)
      }
      if (segments[2] === 'reindex' && method === 'POST') {
        if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') {
          throw new InvalidRequestError('mode must be reparse or rechunk')
        }
        if (body.damagedOnly !== undefined && typeof body.damagedOnly !== 'boolean') {
          throw new InvalidRequestError('damagedOnly must be a boolean')
        }
        const allowHostSource = authMode === 'none' || user?.permissions.includes('settings') === true
        return service.startReindexBase(
          baseId,
          authMode !== 'none' ? (user ?? null) : undefined,
          searchSignal,
          body.mode as 'reparse' | 'rechunk' | undefined,
          allowHostSource,
          body.damagedOnly === true,
        )
      }
      if (segments[2] === 'files-batch' && method === 'POST') {
        const bodyRequest = body as Partial<AddFilesRequest>
        // A malformed body is a client mistake, not a missing endpoint: returning
        // `undefined` here fell through to the "no route" 404, which sends the
        // caller looking for the wrong problem.
        if (!Array.isArray(bodyRequest.files)) {
          throw new InvalidRequestError('files-batch requires a "files" array')
        }
        const parentDirectoryId = typeof bodyRequest.parentDirectoryId === 'string' ? bodyRequest.parentDirectoryId : undefined
        await assertParentDirectoryAccess(service, authMode, user, parentDirectoryId, searchSignal)
        return service.addFiles({
          baseId,
          files: bodyRequest.files
            .filter((file): file is AddFilesItem => typeof file === 'object' && file !== null && typeof (file as AddFilesItem).fileName === 'string')
            .map(file => ({
              fileName: file.fileName,
              ...(typeof file.mimeType === 'string' ? { mimeType: file.mimeType } : {}),
              ...(typeof file.contentBase64 === 'string' ? { contentBase64: file.contentBase64 } : {}),
            })),
          ...(bodyRequest.conflict === 'rename' || bodyRequest.conflict === 'replace' || bodyRequest.conflict === 'detect'
            ? { conflict: bodyRequest.conflict }
            : {}),
          ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
        }, authMode !== 'none' ? (user ?? null) : undefined, searchSignal)
      }
      if (segments[2] === 'restore' && method === 'POST') {
        if (body.config !== undefined && (typeof body.config !== 'object' || body.config === null || Array.isArray(body.config))) {
          throw new InvalidRequestError('restore config must be a JSON object')
        }
        const config = typeof body.config === 'object' && body.config !== null
          ? body.config as BaseConfig
          : undefined
        return service.restoreBase(
          baseId,
          typeof body.name === 'string' ? body.name : '',
          config,
          authMode !== 'none' ? (user ?? null) : null,
          searchSignal,
        )
      }
      if (segments[2] === 'import-directory' && method === 'POST') {
        return service.importDirectory(
          { baseId, path: typeof body.path === 'string' ? body.path : '' },
          authMode !== 'none' ? (user ?? null) : undefined,
        )
      }
      if (segments[2] === 'import-directory-tree' && method === 'POST') {
        return service.importDirectoryTree(
          baseId,
          typeof body.path === 'string' ? body.path : '',
          undefined,
          authMode !== 'none' ? (user ?? null) : undefined,
        )
      }
      if (segments[2] === 'import-path' && method === 'POST') {
        return service.importFromPath(
          baseId,
          typeof body.path === 'string' ? body.path : '',
          authMode !== 'none' ? (user ?? null) : undefined,
        )
      }
      if (segments[2] === 'source-path' && method === 'POST') {
        return service.setBaseSourcePath(
          baseId,
          typeof body.sourceId === 'string' ? body.sourceId : '',
          typeof body.path === 'string' ? body.path : '',
        )
      }
      if (segments[2] === 'directories' && method === 'POST') {
        const parentDirectoryId = typeof body.parentDirectoryId === 'string' ? body.parentDirectoryId : undefined
        await assertParentDirectoryAccess(service, authMode, user, parentDirectoryId, searchSignal)
        const created = await service.createDirectory(
          baseId,
          typeof body.title === 'string' ? body.title : 'directory',
          parentDirectoryId,
        )
        return redactDocumentResponse(created, user, authMode)
      }
      if (segments[2] === 'documents') {
        if (method === 'POST') {
          const parentDirectoryId = typeof body.parentDirectoryId === 'string' ? body.parentDirectoryId : undefined
          await assertParentDirectoryAccess(service, authMode, user, parentDirectoryId, searchSignal)
          if (typeof body.url === 'string') {
            const added = await service.addUrlDocument({
              baseId,
              url: body.url,
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
            } satisfies ImportUrlRequest, searchSignal, authMode !== 'none' ? (user ?? null) : undefined)
            return redactDocumentResponse(added, user, authMode)
          }
          const request = body as Partial<AddTextDocumentRequest & AddFileDocumentRequest>
          if (typeof request.contentBase64 === 'string') {
            const conflict = body.conflict
            const added = await service.addFileDocument({
              baseId,
              fileName: typeof body.fileName === 'string' ? body.fileName : 'document',
              ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(conflict === 'keep' || conflict === 'replace' || conflict === 'rename' || conflict === 'detect'
                ? { conflict: conflict as 'keep' | 'replace' | 'rename' | 'detect' }
                : {}),
              ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
              contentBase64: request.contentBase64,
            }, authMode !== 'none' ? (user ?? null) : undefined, searchSignal)
            return redactDocumentResponse(added, user, authMode)
          }
          const added = await service.addTextDocument({
            baseId,
            title: typeof body.title === 'string' ? body.title : 'untitled',
            content: typeof body.content === 'string' ? body.content : '',
            ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
          }, authMode !== 'none' ? (user ?? null) : undefined)
          return redactDocumentResponse(added, user, authMode)
        }
      }
    }
    return undefined
  }

  // /documents/:id (and sub-resources) + bulk routes
  if (segments[0] === 'documents') {
    if (segments.length === 1) {
      if (method === 'DELETE') {
        const ids = readIds(body)
        if (authMode !== 'none') {
          await service.assertSubtreeAccess(user, ids, searchSignal)
        }
        return service.deleteDocuments(ids, readDeleteOptions(body))
      }
      return undefined
    }
    if (segments.length === 2 && segments[1] === 'delete-impact' && method === 'POST') {
      const ids = readIds(body)
      if (authMode !== 'none') {
        await service.assertSubtreeAccess(user, ids, searchSignal)
      }
      return service.getDeleteImpacts(ids)
    }
    if (segments.length === 2 && segments[1] === 'reindex' && method === 'POST') {
      const ids = readIds(body)
      if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') {
        throw new InvalidRequestError('mode must be reparse or rechunk')
      }
      const mode = body.mode as 'reparse' | 'rechunk' | undefined
      const allowHostSource = authMode === 'none' || user?.permissions.includes('settings') === true
      if (authMode !== 'none') {
        await service.assertSubtreeAccess(user, ids, searchSignal)
        if (mode === undefined && !allowHostSource && service.hasBoundSourceInSubtree(ids)) {
          throw new AuthError(403, 'forbidden', 'Host filesystem rescan requires the settings permission')
        }
      }
      const result = await service.reindexDocuments(ids, {
        ...(mode !== undefined ? { mode } : {}),
        allowHostSource,
      })
      if (authMode !== 'none' && user?.permissions.includes('settings') !== true) {
        return {
          ...result,
          items: result.items.map(item => ({
            ...item,
            relativePath: safePathBasename(item.relativePath) || item.kind,
            ...(item.error !== undefined ? { error: { code: item.error.code, message: 'reindex failed' } } : {}),
          })),
        }
      }
      return result
    }
    const documentId = segments[1]
    if (authMode !== 'none' && service.canAccessDocument) {
      const fresh = method === 'GET' && segments.length === 3
        && (segments[2] === 'raw' || segments[2] === 'citation-view' || segments[2] === 'text-window' || segments[2] === 'page-image')
      if (!await service.canAccessDocument(user, documentId, searchSignal, fresh)) {
        throw new NotFoundError(`document not found: ${documentId}`)
      }
    }
    const processing = query.get('processingRevision')
    if (method === 'GET' && processing !== null && ['raw', 'citation-view', 'text-window'].includes(segments[2] ?? '')) {
      if (!processing || service.getDocumentHeader(documentId).processing?.revision !== processing) {
        throw new DocumentChangedError(true)
      }
    }
    const publication = query.get('publication') ?? undefined
    if (method === 'GET' && publication !== undefined && (segments.length === 2 || segments[2] === 'chunks' || segments[2] === 'citation-view' || segments[2] === 'raw')) {
      if (documentRevision(service.getDocumentHeader(documentId)) !== publication) {
        throw new DocumentChangedError()
      }
    }
    if (segments.length === 4 && segments[2] === 'artifacts' && method === 'GET') {
      const revision = query.get('revision')
      if (revision === null || revision === '') throw new InvalidRequestError('evidence revision is required')
      return { rawDownload: true, inline: true, ...await service.getEvidenceAsset(documentId, segments[3]!, revision) } satisfies RawDownload
    }
    if (segments.length === 2) {
      if (method === 'GET') {
        const rawTextLimit = readIntQuery(query, 'rawTextLimit')
        const includeChunks = query.get('includeChunks') !== 'false'
        const opts = {
          includeChunks,
          ...(rawTextLimit !== undefined ? { rawTextLimit } : {}),
        }
        return authMode !== 'none' && service.getDocumentFor
          ? service.getDocumentFor(user, documentId, opts, searchSignal)
          : service.getDocument(documentId, opts)
      }
      if (method === 'PATCH') {
        const renamed = await service.renameDocument(documentId, typeof body.title === 'string' ? body.title : '')
        return redactDocumentResponse(renamed, user, authMode)
      }
      if (method === 'DELETE') {
        if (authMode !== 'none') {
          await service.assertSubtreeAccess(user, [documentId], searchSignal)
        }
        return service.deleteDocument(documentId, readDeleteOptions(body, query.get('recursive') === 'true'))
          .then(() => ({ deleted: true }))
      }
      return undefined
    }
    if (segments.length === 3) {
      if (segments[2] === 'cancel' && method === 'POST') return service.cancelProcessing(documentId)
      if (segments[2] === 'evidence' && method === 'GET') {
        const pageIndex = strictIntQuery(query, 'pageIndex', 0, 100_000)
        const blockOffset = strictIntQuery(query, 'blockOffset', 0, 32 * 1024 * 1024)
        const maxTokens = strictIntQuery(query, 'maxTokens', 128, 4096)
        const blockId = query.get('blockId') ?? undefined
        if (blockOffset !== undefined && blockId === undefined) throw new InvalidRequestError('blockOffset requires blockId')
        return service.readDocumentEvidence(documentId, { revision: query.get('revision') ?? undefined, pageIndex, blockId, blockOffset, maxTokens })
      }
      if (segments[2] === 'chunks' && method === 'GET') {
        // Every chunk carries its embedding vector (1024 floats by default, so
        // megabytes per document), and the panel's preview never reads it.
        // `includeEmbeddings=false` drops it from the payload; the default keeps
        // the historical shape for existing callers.
        const withEmbeddings = query.get('includeEmbeddings') !== 'false'
        return service.listChunks(documentId, readIntQuery(query, 'limit'), readIntQuery(query, 'offset'), withEmbeddings)
      }
      if (segments[2] === 'reindex' && method === 'POST') {
        if (body.mode !== undefined && body.mode !== 'reparse' && body.mode !== 'rechunk') throw new InvalidRequestError('mode must be reparse or rechunk')
        const allowHostSource = authMode === 'none' || user?.permissions.includes('settings') === true
        if (authMode !== 'none') {
          await service.assertSubtreeAccess(user, [documentId], searchSignal)
          if (body.mode === undefined && !allowHostSource && service.hasBoundSourceInSubtree([documentId])) {
            throw new AuthError(403, 'forbidden', 'Host filesystem rescan requires the settings permission')
          }
        }
        const reindexed = await service.reindexDocument(documentId, {
          ...(body.mode !== undefined ? { mode: body.mode as 'reparse' | 'rechunk' } : {}),
          allowHostSource,
        })
        return redactDocumentResponse(reindexed, user, authMode)
      }
      if (segments[2] === 'sync-settings' && method === 'PUT') {
        if (typeof body.intervalMinutes !== 'number' || ![0, 5, 15, 60].includes(body.intervalMinutes)) {
          throw new InvalidRequestError('intervalMinutes must be 0, 5, 15 or 60')
        }
        return service.setDirectorySyncInterval(documentId, body.intervalMinutes)
      }
      if (segments[2] === 'rescan') {
        if (method === 'GET') {
          return redactRescanSnapshot(service.getDirectoryRescan(documentId), user, authMode)
        }
        if (method === 'POST') {
          if (authMode !== 'none') {
            await service.assertSubtreeAccess(user, [documentId], searchSignal)
          }
          if (body.runId !== undefined && (typeof body.runId !== 'string' || body.runId.length === 0 || body.runId.length > 128)) {
            throw new InvalidRequestError('runId must be a non-empty string of at most 128 characters')
          }
          return redactRescanSnapshot(service.startDirectoryRescan(documentId, body.runId as string | undefined), user, authMode)
        }
      }
      if (segments[2] === 'delete-impact' && method === 'GET') {
        if (authMode !== 'none') {
          await service.assertSubtreeAccess(user, [documentId], searchSignal)
        }
        return service.getDeleteImpact(documentId)
      }
      if (segments[2] === 'refresh' && method === 'POST') {
        return service.refreshUrlDocument(documentId, authMode !== 'none' ? (user ?? null) : undefined)
      }
      if (segments[2] === 'text-window' && method === 'GET') {
        const before = strictIntQuery(query, 'before', 0, Number.MAX_SAFE_INTEGER)
        const after = strictIntQuery(query, 'after', 0, Number.MAX_SAFE_INTEGER)
        if (before !== undefined && after !== undefined) throw new InvalidRequestError('choose one direction')
        const chunkId = query.get('chunkId') ?? undefined
        if (chunkId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(chunkId)) throw new InvalidRequestError('invalid chunkId')
        const result = await service.getCitationText(documentId, {
          page: strictIntQuery(query, 'page', 0, MAX_CITATION_PAGE_INDEX),
          chunkId, before, after, revision: query.get('revision') ?? undefined,
          quoteOnly: query.get('quoteOnly') === '1',
          quote: exactCitationQuery(query),
          excerpt: query.get('excerpt') ?? undefined,
          quoteHint: query.get('quoteHint')?.slice(0, 1_000),
        }, searchSignal)
        return { ...result, title: safeSourceText(result.title) }
      }
      if (segments[2] === 'citation-view' && method === 'GET') {
        const chunkId = query.get('chunkId') ?? undefined
        if (chunkId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(chunkId)) {
          throw new InvalidRequestError('invalid chunkId')
        }
        const page = strictIntQuery(query, 'page', 0, MAX_CITATION_PAGE_INDEX)
        const quote = exactCitationQuery(query)
        if (query.get('original') === '1') {
          const view = await service.getCitationOriginal(documentId, searchSignal)
          if (view) return view
        }
        return service.getCitationView(
          documentId,
          chunkId,
          page,
          quote,
          searchSignal,
          citationHint(query.get('hint')),
          query.get('quoteHint')?.slice(0, 1_000),
          query.get('excerpt') ?? undefined,
          query.get('quoteOnly') === '1',
        )
      }
      if (segments[2] === 'page-image' && method === 'GET') {
        const page = strictIntQuery(query, 'page', 0, MAX_CITATION_PAGE_INDEX) ?? 0
        const image = await service.getDocumentPageImage(documentId, page, query.get('revision') ?? undefined, searchSignal)
        if (image === undefined) throw new SourceUnavailableError()
        return {
          rawDownload: true,
          inline: true,
          bytes: image.png,
          fileName: `page-${String(page + 1)}.png`,
          mimeType: 'image/png',
        } satisfies RawDownload
      }
      if (segments[2] === 'raw' && method === 'GET') {
        if (!isValidDocumentId(documentId)) throw new SourceUnavailableError()
        const raw = service.getRawFileFor
          ? await service.getRawFileFor(user, documentId, searchSignal)
          : await service.getRawFile(documentId)
        if (raw === undefined) throw new SourceUnavailableError()
        // `?inline=1` serves the bytes for in-panel embedding (Cherry's file
        // preview); the default stays an attachment download.
        return { rawDownload: true, inline: query.get('inline') === '1', ...raw }
      }
    }
    return undefined
  }

  // /search
  if (segments[0] === 'search' && method === 'POST') {
    // `request.query.trim()` is the service's first statement; an absent query
    // used to surface as an internal TypeError reported as a 500.
    if (typeof body.query !== 'string' || body.query.trim() === '') {
      throw new InvalidRequestError('search requires a non-empty "query"')
    }
    searchStringList(body.baseIds, 'baseIds')
    searchStringList(body.queries, 'queries')
    if (body.baseId !== undefined && body.baseIds !== undefined) throw new InvalidRequestError('specify either baseId or baseIds')
    for (const name of ['mmr', 'groupByDocument', 'exactVector', 'semantic', 'adaptive', 'requireEvidence', 'multiHop']) {
      if (body[name] !== undefined && typeof body[name] !== 'boolean') throw new InvalidRequestError(`${name} must be a boolean`)
    }
    if (body.mode !== undefined && (typeof body.mode !== 'string' || !['auto', 'lexical', 'vector', 'hybrid'].includes(body.mode))) {
      throw new InvalidRequestError('invalid search mode')
    }
    if (body.topK !== undefined && !Number.isInteger(body.topK)) throw new InvalidRequestError('topK must be an integer')
    if (body.threshold !== undefined && !Number.isFinite(body.threshold)) throw new InvalidRequestError('threshold must be a number')
    if (body.query.length > 2000 || (body.queries as string[] | undefined)?.some(q => q.length > 2000)) {
      throw new InvalidRequestError('search queries must not exceed 2000 characters')
    }
    if (body.baseId !== undefined && typeof body.baseId !== 'string') throw new InvalidRequestError('baseId must be a string')
    if (body.filter !== undefined) {
      if (typeof body.filter !== 'object' || body.filter === null || Array.isArray(body.filter)) {
        throw new InvalidRequestError('filter must be an object')
      }
      const filter = body.filter as Record<string, unknown>
      if (filter.titleIncludes !== undefined && typeof filter.titleIncludes !== 'string') {
        throw new InvalidRequestError('filter.titleIncludes must be a string')
      }
      for (const name of ['updatedAfter', 'updatedBefore']) {
        if (filter[name] !== undefined && !Number.isFinite(filter[name])) throw new InvalidRequestError(`filter.${name} must be a number`)
      }
      for (const key of ['docIds', 'sourceTypes', 'excludeDocIds', 'titleExcludes']) searchStringList(filter[key], `filter.${key}`)
    }
    if (authMode !== 'none' && service.searchFor) {
      return service.searchFor(user, body as unknown as SearchRequest, { signal: searchSignal })
    }
    return service.search(body as unknown as SearchRequest, { signal: searchSignal })
  }

  return undefined
}

function readDeleteOptions(body: Record<string, unknown>, queryRecursive = false): { recursive: boolean; revisions?: Record<string, string> } {
  const recursive = queryRecursive || body.recursive === true
  if (body.revisions === undefined) return { recursive }
  if (typeof body.revisions !== 'object' || body.revisions === null || Array.isArray(body.revisions)) {
    throw new InvalidRequestError('revisions must be an object mapping document IDs to revision digests')
  }
  const revisions: Record<string, string> = {}
  for (const [key, value] of Object.entries(body.revisions as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new InvalidRequestError('revision values must be strings')
    revisions[key] = value
  }
  return { recursive, revisions }
}

function authModeOf(service: KnowledgeService): AuthMode {
  return service.authMode ?? 'none'
}

/** Mask secrets on GET/PUT /knowledge/config so plaintext credentials are never
 *  echoed back over HTTP. `sharepointClientSecret` is always masked; all API
 *  keys are masked whenever opt-in authentication (`local` | `ad`) is enabled. */
export function maskConfigForHttp(
  config: KnowledgeConfig,
  authMode: AuthMode,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config }
  const pairs = authMode === 'none'
    ? ALL_SECRET_CONFIG_KEYS.filter(([key]) => key === 'sharepointClientSecret')
    : ALL_SECRET_CONFIG_KEYS
  for (const [key, flag] of pairs) {
    if (!(key in out)) continue
    const value = out[key]
    const present = typeof value === 'string' && value.length > 0
    out[key] = ''
    out[flag] = present
  }
  return out
}

/** Preserve saved secrets when the client omits a masked secret or echoes empty/sentinel values. */
function sanitizeConfigWrite(body: Record<string, unknown>, authMode: AuthMode): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  const flags = new Set<string>(ALL_SECRET_CONFIG_KEYS.map(([, flag]) => flag))
  const maskedSecrets = new Set<string>(
    (authMode === 'none'
      ? ALL_SECRET_CONFIG_KEYS.filter(([key]) => key === 'sharepointClientSecret')
      : ALL_SECRET_CONFIG_KEYS
    ).map(([key]) => key),
  )
  for (const [key, value] of Object.entries(body)) {
    if (flags.has(key)) continue
    if (maskedSecrets.has(key)) {
      if (value === undefined || value === '' || value === SECRET_MASK_SENTINEL) continue
      if (value === null) {
        next[key] = ''
        continue
      }
    }
    next[key] = value
  }
  return next
}

function safePathBasename(raw: string): string {
  if (!raw) return ''
  return raw.split(/[\\/]/).filter(Boolean).pop() ?? ''
}

function redactJobForNonAdmin<T extends { current: string; errors: unknown[] }>(job: T): Omit<T, 'warnings'> & { current: string; errors: [] } {
  const { warnings: _w, ...rest } = job as T & { warnings?: unknown }
  return { ...rest, current: safePathBasename(job.current), errors: [] }
}

function redactSourceInfoItem(item: NonNullable<BaseSummary['sourceInfo']>[number]): NonNullable<BaseSummary['sourceInfo']>[number] {
  const lastDirectorySync = item.lastDirectorySync
    ? (({ error: _err, ...syncRest }) => syncRest)(item.lastDirectorySync)
    : undefined
  if (item.sourcePath === undefined) {
    return lastDirectorySync !== undefined ? { ...item, lastDirectorySync } : item
  }
  const { sourcePath, lastDirectorySync: _oldSync, ...rest } = item
  const baseName = safePathBasename(sourcePath)
  const safeText = item.text === sourcePath || item.text.includes('/') || item.text.includes('\\')
    ? (baseName || item.kind)
    : item.text
  return {
    ...rest,
    text: safeText,
    bound: true,
    ...(lastDirectorySync !== undefined ? { lastDirectorySync } : {}),
  }
}

function redactBasesForUser(bases: BaseSummary[], user: SessionUser | undefined): BaseSummary[] {
  const isAdmin = user?.permissions.includes('settings') === true
  if (isAdmin) return bases
  return bases.map(base => {
    const sourceInfo = base.sourceInfo?.map(redactSourceInfoItem)
    if (!base.config) return sourceInfo ? { ...base, sourceInfo } : base
    const cfg: Record<string, unknown> = { ...base.config }
    for (const secret of BASE_SECRET_KEYS) delete cfg[secret]
    delete cfg.notificationWebhookUrl
    delete cfg.ovModelDir
    delete cfg.ovPython
    for (const urlKey of BASE_REDACT_URL_KEYS) {
      if (typeof cfg[urlKey] === 'string' && cfg[urlKey]) {
        cfg[urlKey] = displayUrl(cfg[urlKey] as string)
      }
    }
    if (base.config.smb) {
      const { localRoot: _lr, ...safeSmb } = base.config.smb
      cfg.smb = safeSmb
    }
    if (base.config.sharepoint) {
      cfg.sharepoint = redactSharePointSourceForUser(base.config.sharepoint)
    }
    return { ...base, ...(sourceInfo ? { sourceInfo } : {}), config: cfg as BaseConfig }
  })
}

function redactSharePointSyncRun(run: SharePointSyncRun | undefined): SharePointSyncRun | undefined {
  if (!run) return undefined
  const { error: _err, ...safeRun } = run
  return safeRun
}

function redactSharePointSourceForUser(source: SharePointSource): SharePointSource {
  const {
    deltaToken: _dt,
    deltaLink: _dl,
    continuation: _c,
    reconciliation: _r,
    delegated: _del,
    lastSync,
    ...safeSp
  } = source
  const safeLastSync = redactSharePointSyncRun(lastSync)
  return {
    ...safeSp,
    ...(safeLastSync !== undefined ? { lastSync: safeLastSync } : {}),
  }
}

function redactProcessingStatusForUser(
  status: ProcessingStatus,
  user: SessionUser | undefined,
  authMode: AuthMode,
): ProcessingStatus {
  if (authMode === 'none' || user?.permissions.includes('settings') === true) return status
  if (!status.embedding?.lanes) return status
  return {
    ...status,
    embedding: {
      ...status.embedding,
      lanes: status.embedding.lanes.map(({ reason: _r, ...publicLane }) => publicLane),
    },
  }
}

/** Validate a caller-supplied model endpoint against SSRF before invoking it.
 *  Private/loopback/reserved targets require `settings` when auth is active;
 *  public hostnames are resolved and pinned via `withValidatedHost`. */
async function withModelEndpoint<T>(
  raw: unknown,
  user: SessionUser | undefined,
  authMode: AuthMode,
  run: (endpoint: string) => T,
): Promise<Awaited<T>> {
  const label = 'baseUrl'
  if (raw === undefined || raw === null || raw === '') return await run('')
  if (typeof raw !== 'string') throw new InvalidRequestError('baseUrl must be a string')
  if (!raw.trim()) return await run('')
  let url: URL
  try { url = new URL(raw) } catch { throw new InvalidRequestError(`${label} must be an http(s) URL`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new InvalidRequestError(`${label} must be an http(s) URL`)
  if (url.username || url.password || url.hash) throw new InvalidRequestError('baseUrl cannot contain userinfo or a fragment')
  const privileged = authMode === 'none' || user?.permissions.includes('settings') === true
  const host = normalizeHostname(url.hostname)
  if (isBlockedUrlHost(host)) {
    if (!privileged) throw new AuthError(403, 'forbidden', `${label} requires the settings permission for local or private addresses`)
    return await run(url.toString())
  }
  if (!privileged) {
    let addresses: Array<{ address: string; family: number }>
    try {
      addresses = await lookup(host, { all: true, verbatim: true })
    } catch {
      throw new InvalidRequestError(`${label} host could not be resolved`)
    }
    if (addresses.length === 0) throw new InvalidRequestError(`${label} host could not be resolved`)
    if (addresses.some(entry => isBlockedUrlHost(entry.address))) {
      throw new AuthError(403, 'forbidden', `${label} resolves to a local or private address; the settings permission is required`)
    }
    return await withValidatedHost(
      url.toString(),
      addresses.map(entry => ({ address: entry.address, family: entry.family === 6 ? 6 as const : 4 as const })),
      () => run(url.toString()),
    )
  }
  return await run(url.toString())
}

async function assertParentDirectoryAccess(
  service: KnowledgeService,
  authMode: AuthMode,
  user: SessionUser | undefined,
  parentDirectoryId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (authMode === 'none' || parentDirectoryId === undefined) return
  if (service.canAccessDocument && !await service.canAccessDocument(user, parentDirectoryId, signal, true)) {
    throw new NotFoundError(`document not found: ${parentDirectoryId}`)
  }
}

const INTERNAL_DOC_RESPONSE_KEYS = new Set([
  'acl',
  'pendingSourceChildren',
  'relocationRoots',
  'sharePointDriveId',
  'sharePointSiteId',
  'sharePointItemId',
  'sharePointETag',
  'sharePointReconciled',
  'sharePointReconciliation',
  'sharePointWithheld',
  'sharePointPath',
  'sharePointContentUpdatedAt',
  'graphPublicationPending',
  'quotaUserId',
  'quotaReservedBytes',
  'rawText',
])

function redactDocumentResponse<T extends object>(
  value: T,
  user: SessionUser | undefined,
  authMode: AuthMode,
): Record<string, unknown> | T {
  if (authMode === 'none') return value
  const isAdmin = user?.permissions.includes('settings') === true
  const out: Record<string, unknown> = {}
  const record = value as Record<string, unknown>
  for (const [key, entry] of Object.entries(record)) {
    if (INTERNAL_DOC_RESPONSE_KEYS.has(key)) continue
    if (key === 'sourcePath' && !isAdmin) {
      if (entry !== undefined) out.bound = true
      continue
    }
    if (key === 'sync' && !isAdmin && entry && typeof entry === 'object') {
      const syncObj = entry as Record<string, unknown>
      out.sync = { ...syncObj, items: [] }
      continue
    }
    if (key === 'lastDirectorySync' && !isAdmin && entry && typeof entry === 'object') {
      const { error: _err, ...safeRun } = entry as Record<string, unknown>
      out.lastDirectorySync = safeRun
      continue
    }
    out[key] = entry
  }
  if (record.sourcePath !== undefined && isAdmin) out.bound = true
  return out
}

function redactRescanSnapshot<T extends { active?: { lastPath?: string }; last?: { error?: string } }>(
  snapshot: T,
  user: SessionUser | undefined,
  authMode: AuthMode,
): T {
  if (authMode === 'none' || user?.permissions.includes('settings') === true) return snapshot
  const active = snapshot.active
    ? (({ lastPath: _lp, ...rest }) => rest)(snapshot.active)
    : undefined
  const last = snapshot.last
    ? (({ error: _err, ...rest }) => rest)(snapshot.last)
    : undefined
  return {
    ...(active !== undefined ? { active } : {}),
    ...(last !== undefined ? { last } : {}),
  } as T
}

function requiredPermission(method: string, segments: string[]): Permission | readonly Permission[] | undefined {
  const root = segments[0]
  if (root === 'admin') return 'policy'
  if (root === 'usage' && segments[1] === 'research-totals') return ['settings', 'policy']
  if (root === 'embeddings') {
    if (segments[1] === 'status' && method === 'GET') return 'read'
    if (segments[1] === 'interactive' && method === 'POST') return ['models', 'settings']
    return 'settings'
  }
  if (root === 'config' || root === 'processors' || root === 'sharepoint') return 'settings'
  if (root === 'import-directory') return ['sync', 'settings']
  if (root === 'reindex' || root === 'indexing-status') return 'sync'
  if (root === 'local-model-status') return method === 'GET' ? 'read' : 'models'
  if (root === 'local-models' && (segments[1] === 'cache-directory' || segments[1] === 'migrate')) {
    return 'settings'
  }
  if (root === 'model-suggestions' && method === 'GET') return ['models', 'settings']
  if (root === 'local-models' && segments.length === 1 && method === 'GET') return ['models', 'settings']
  if (root === 'local-ollama' && segments[1] === 'tags' && method === 'GET') return ['models', 'settings']
  if (root === 'probe-embedding-dimensions' && method === 'POST') return ['models', 'settings']
  if (root === 'ocr' || root === 'local-models' || root === 'local-ocr' || root === 'local-ollama'
    || root === 'model-suggestions' || root === 'probe-embedding-dimensions') {
    return 'models'
  }
  if (root === 'onedrive' || root === 'search' || root === 'chat-view' || root === 'notifications') return 'read'
  if (root === 'groups' || root === 'knowledge-toggle') return method === 'GET' ? 'read' : 'settings'
  if (root === 'bases') {
    if (segments.length === 1) return method === 'GET' ? 'read' : 'settings'
    if (segments.length === 2) return 'settings'
    if (segments[2] === 'sharepoint') return segments[3] === 'sync' ? 'sync' : 'read'
    if (segments[2] === 'restore' || segments[2] === 'export'
      || segments[2] === 'import-directory' || segments[2] === 'import-directory-tree'
      || segments[2] === 'import-path' || segments[2] === 'source-path') return 'settings'
    if (method === 'GET') return 'read'
    return 'sync'
  }
  if (root === 'documents') {
    if (segments[2] === 'sync-settings') return 'settings'
    if (segments[2] === 'rescan' && method === 'POST') return 'settings'
    return method === 'GET' ? 'read' : 'sync'
  }
  return method === 'GET' ? 'read' : 'sync'
}

function bodyLimitFor(segments: string[]): number {
  const first = segments[0] ?? ''
  if (first === 'auth' || first === 'onedrive') return AUTH_BODY_BYTES
  if (first === 'import') return MAX_BODY_BYTES
  if (first === 'bases' && (segments[2] === 'files-batch' || segments[2] === 'documents' || segments[2] === 'restore')) {
    return MAX_BODY_BYTES
  }
  return JSON_BODY_BYTES
}

function normalizeIpAddress(address: string | undefined): string {
  const trimmed = (address ?? '').trim()
  if (isIP(trimmed) === 4) return trimmed
  if (trimmed.includes('%') || isIP(trimmed) !== 6) return ''
  return new SocketAddress({ address: trimmed, family: 'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/, '')
}

const LOOPBACK_KNOWLEDGE_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?$/i
const TRUSTED_HOSTS_ENV = 'DSH_KNOWLEDGE_TRUSTED_HOSTS'
let trustedHostsRaw: string | undefined
let trustedHostsCache = new Set<string>()

function configuredTrustedHosts(): Set<string> {
  const raw = process.env[TRUSTED_HOSTS_ENV] ?? ''
  if (raw === trustedHostsRaw) return trustedHostsCache
  trustedHostsRaw = raw
  trustedHostsCache = new Set(
    raw.split(',').map(entry => entry.trim().toLowerCase()).filter(entry => entry !== ''),
  )
  return trustedHostsCache
}

function isTrustedKnowledgeHost(host: string | undefined): boolean {
  if (host === undefined) return false
  const normalized = host.trim().toLowerCase()
  return normalized !== ''
    && (LOOPBACK_KNOWLEDGE_HOST.test(normalized) || configuredTrustedHosts().has(normalized))
}

function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some(name => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'))
}

function isTrustedOrigin(originHeader: string, hostHeader: string | undefined, publicOrigin: string | undefined): boolean {
  const trimmed = originHeader.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== trimmed) return false
  const candidate = parsed.origin.toLowerCase()
  if (hostHeader) {
    const normalizedHost = hostHeader.trim().toLowerCase()
    if (normalizedHost) {
      for (const proto of ['http', 'https'] as const) {
        try {
          if (new URL(`${proto}://${normalizedHost}`).origin.toLowerCase() === candidate) return true
        } catch { /* ignore malformed host */ }
      }
    }
  }
  if (publicOrigin) {
    try {
      if (new URL(publicOrigin).origin.toLowerCase() === candidate) return true
    } catch { /* ignore malformed publicOrigin */ }
  }
  return false
}

function requireTrustedKnowledgeRequest(req: IncomingMessage, hasSocket: boolean, peerAddress: string | undefined): void {
  if (hasForwardingHeaders(req)) {
    throw new AuthError(403, 'forbidden', 'Proxied knowledge requests require local or AD authentication')
  }
  if (hasSocket) {
    if (!isLoopbackAddress(peerAddress)) {
      throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests must come from this machine')
    }
    if (!isTrustedKnowledgeHost(req.headers.host)) {
      throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests require a loopback or configured trusted Host header')
    }
    return
  }
  if (req.headers.host !== undefined && !isTrustedKnowledgeHost(req.headers.host)) {
    throw new AuthError(403, 'forbidden', 'Trusted-local knowledge requests require a loopback or configured trusted Host header')
  }
}

function requireTrustedOriginAndFetchSite(req: IncomingMessage, service: KnowledgeService): void {
  const rawFetchSite = req.headers['sec-fetch-site']
  const fetchSite = Array.isArray(rawFetchSite) ? rawFetchSite[0] : rawFetchSite
  if (typeof fetchSite === 'string') {
    const normalized = fetchSite.trim().toLowerCase()
    if (normalized !== 'same-origin' && normalized !== 'none') {
      throw new AuthError(403, 'forbidden', 'Cross-site knowledge requests are not allowed')
    }
  }
  const rawOrigin = req.headers.origin
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin
  if (typeof origin === 'string') {
    const publicOrigin = process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.trim() || service.citationOrigin?.()
    if (!isTrustedOrigin(origin, req.headers.host, publicOrigin)) {
      throw new AuthError(403, 'forbidden', 'Cross-origin knowledge requests are not allowed')
    }
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.')
}

function isTrustedLoginProxy(remoteAddress: string | undefined): boolean {
  const remote = normalizeIpAddress(remoteAddress)
  if (!remote) return false
  const configured = process.env.DSH_KNOWLEDGE_TRUSTED_PROXIES?.trim()
  if (configured) {
    const allowed = configured.split(',').map(entry => normalizeIpAddress(entry)).filter(Boolean)
    return allowed.includes(remote)
  }
  return Boolean(process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.startsWith('https://')) && isLoopbackAddress(remote)
}

function requestIsSecure(req: IncomingMessage, peerAddress: string | undefined): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true
  if (process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN?.startsWith('https://')) return true
  const peer = peerAddress ?? ''
  if (!isLoopbackAddress(peer) && !isTrustedLoginProxy(peer)) return false
  const proto = req.headers['x-forwarded-proto']
  const raw = Array.isArray(proto) ? proto[0] ?? '' : proto ?? ''
  return raw.split(',').at(-1)?.trim().toLowerCase() === 'https'
}

function loginPeerAddress(req: IncomingMessage, peerAddress: string | undefined): string {
  const remote = normalizeIpAddress(peerAddress)
  if (!isTrustedLoginProxy(remote)) return remote
  const header = req.headers['x-forwarded-for']
  const raw = Array.isArray(header) ? header.join(',') : header ?? ''
  // Walk right-to-left stopping at the first untrusted hop so client-supplied
  // leftmost X-Forwarded-For values cannot spoof the rate-limit key.
  for (const part of raw.split(',').reverse()) {
    const hop = normalizeIpAddress(part)
    if (!hop) return remote
    if (!isTrustedLoginProxy(hop)) return hop
  }
  return remote
}

async function handleAuth(
  service: KnowledgeService,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  segments: string[],
  body: Record<string, unknown>,
  peerAddress: string | undefined,
): Promise<void> {
  const action = segments[1]
  const mode = authModeOf(service)
  const chatReaders = splitChatReaderEnabled() && mode !== 'none'
  const secure = requestIsSecure(req, peerAddress)
  const setAuthCookies = (token: string, maxAgeSeconds: number) => {
    const main = sessionCookie(token, maxAgeSeconds, { secure })
    res.setHeader('set-cookie', chatReaders && service.auth
      ? [main, chatReaderCookie(service.auth, token, secure)]
      : main)
  }

  if (action === 'status' && method === 'GET' && segments.length === 2) {
    writeJson(res, 200, { ok: true, value: service.authStatus(req) })
    return
  }

  if (action === 'chat-reader' && method === 'POST' && segments.length === 2 && chatReaders && service.auth) {
    res.setHeader('set-cookie', chatReaderCookie(service.auth, tokenFromCookie(req.headers.cookie), secure))
    writeJson(res, 200, { ok: true, value: { issued: true } })
    return
  }

  if (action === 'login' && method === 'POST' && segments.length === 2) {
    const password = body.password
    if (typeof password !== 'string' || password.length === 0) throw new InvalidRequestError('password is required')
    const username = typeof body.username === 'string' ? body.username : ''
    // Capture any existing session cookie so account switches revoke the old
    // session and dispose its Kerberos ticket cache immediately upon login.
    const priorToken = tokenFromCookie(req.headers.cookie)
    const result = await service.login(username, password, loginPeerAddress(req, peerAddress))
    if (priorToken && priorToken !== result.token) {
      await service.logout(priorToken).catch(() => {})
    }
    setAuthCookies(result.token, result.maxAgeSeconds)
    const status: AuthStatus = {
      mode: service.authMode,
      signedIn: true,
      user: publicUser(result.user),
      canConfigure: canConfigure(result.user),
      bootstrap: false,
    }
    writeJson(res, 200, { ok: true, value: status })
    return
  }

  if (action === 'logout' && method === 'POST' && segments.length === 2) {
    const token = tokenFromCookie(req.headers.cookie)
    const signedOut = await service.logout(token)
    setAuthCookies('', 0)
    writeJson(res, 200, { ok: true, value: { signedOut } })
    return
  }

  if (action === 'password' && method === 'POST' && segments.length === 2) {
    const password = body.password
    if (typeof password !== 'string' || password.length === 0) throw new InvalidRequestError('password is required')
    const bootstrap = service.authStatus(req).bootstrap
    if (bootstrap) {
      if (!isLoopbackAddress(peerAddress)) {
        throw new AuthError(403, 'forbidden', 'first-run admin setup is only allowed from this machine')
      }
      if (req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined) {
        throw new AuthError(403, 'forbidden', 'first-run admin setup refuses proxied requests')
      }
    }
    const actor = service.auth.authenticate(req)
    const setupToken = typeof body.setupToken === 'string' ? body.setupToken : undefined
    await service.setAdminPassword(password, actor, setupToken)
    if (bootstrap) {
      const result = await service.login('', password, peerAddress ?? '')
      setAuthCookies(result.token, result.maxAgeSeconds)
      writeJson(res, 200, {
        ok: true,
        value: {
          mode: service.authMode,
          signedIn: true,
          user: publicUser(result.user),
          canConfigure: canConfigure(result.user),
          bootstrap: false,
        } satisfies AuthStatus,
      })
      return
    }
    setAuthCookies('', 0)
    writeJson(res, 200, { ok: true, value: service.authStatus(req) })
    return
  }

  if (action === 'policy' && method === 'GET' && segments.length === 2) {
    service.requirePermission(req, 'policy')
    writeJson(res, 200, { ok: true, value: service.auth.policySnapshot() })
    return
  }

  throw new AuthError(404, 'not_found', 'Unknown authentication route')
}

function searchStringList(value: unknown, name: string): void {
  if (optionalStringList(value, name) === null) throw new InvalidRequestError(`${name} must be an array of strings`)
}

function optionalStringList(value: unknown, name: string): string[] | null | undefined {
  if (value === undefined || value === null) return value
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new InvalidRequestError(`${name} must be an array of strings`)
  }
  return value
}

async function readJson(req: IncomingMessage, maxBytes = JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  const mediaType = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType === '') return {}
  if (mediaType !== 'application/json') throw new InvalidRequestError('content type must be application/json')
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) throw new InvalidRequestError('request body too large')
  const text = await readBody(req, maxBytes)
  if (text.trim().length === 0) return {}
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new InvalidRequestError('body is not valid JSON')
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidRequestError('body must be a JSON object')
  }
  return body as Record<string, unknown>
}

async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.byteLength
    if (size > maxBytes) throw new InvalidRequestError('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const json = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
  res.end(json)
}

function readIds(body: Record<string, unknown>): string[] {
  return Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
}

function readIntQuery(query: URLSearchParams, key: string): number | undefined {
  const raw = query.get(key)
  if (raw === null || raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : undefined
}

function strictIntQuery(query: URLSearchParams, key: string, min: number, max: number): number | undefined {
  const raw = query.get(key)
  if (raw === null) return undefined
  const value = Number(raw)
  if (raw.trim() === '' || !Number.isInteger(value) || value < min || value > max) throw new InvalidRequestError(`invalid ${key}`)
  return value
}

function citationHint(raw: string | null): number | undefined {
  if (raw === null || !/^(?:0|[1-9][0-9]{0,5})$/.test(raw)) return undefined
  const page = Number(raw)
  return page <= MAX_CITATION_PAGE_INDEX ? page : undefined
}

function exactCitationQuery(query: URLSearchParams): string | undefined {
  const quote = query.get('quote') ?? undefined
  if (quote && quote.length > 2_000) throw new InvalidRequestError('An exact citation quote cannot exceed 2,000 UTF-16 units')
  return quote
}

function safeSourceText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
}

class SourceUnavailableError extends Error {
  constructor() {
    super('source unavailable')
    this.name = 'SourceUnavailableError'
  }
}

/** Browser response for an unavailable or replaced original file. */
function writeSourceUnavailable(req: IncomingMessage, res: ServerResponse, changed?: DocumentChangedError): void {
  const acceptsHtml = (req.headers.accept ?? '')
    .split(',')
    .some(part => part.trim().toLowerCase().startsWith('text/html'))
  if (!acceptsHtml) {
    if (changed) {
      writeJson(res, 409, {
        ok: false,
        error: {
          code: 'conflict',
          message: changed.message,
          ...(changed.supersededCitation ? { reason: 'superseded_citation' } : {}),
        },
      })
    } else {
      writeJson(res, 404, { ok: false, error: { code: 'not_found', message: 'source unavailable' } })
    }
    return
  }
  const body = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="color-scheme" content="light dark"><title>Source unavailable</title></head>'
    + '<body style="font-family:system-ui,sans-serif;line-height:1.5;margin:2rem auto;max-width:40rem;padding:0 1rem">'
    + '<h1>Source unavailable</h1>'
    + (changed?.supersededCitation ? '<p>The cited version has changed. Search again to open the current source.</p>'
      : changed ? '<p>This document changed. Reload the citation or search again to open the current version.</p>'
      : '<p>The original file for this citation is no longer stored in this knowledge base.</p>'
        + '<p>Search the knowledge base again, or re-import the document, to restore the source.</p>')
    + '</body></html>'
  res.writeHead(changed ? 409 : 404, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
    'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  })
  res.end(body)
}
