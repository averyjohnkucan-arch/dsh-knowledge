/**
 * The host knowledge service (`ctx.knowledge`): durable bases/documents/chunks
 * in SQLite, OCR ingestion to Markdown, hybrid retrieval, AD-authenticated
 * per-user access control, folder and SharePoint sources, and the
 * `/knowledge/*` JSON API.
 * @module dsh-knowledge/knowledge
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

import type {
  AuthStatus,
  BaseSource,
  BaseSummary,
  CreateBaseRequest,
  DocumentSummary,
  IngestReport,
  SearchResponse,
  ServerStats,
  SessionUser,
} from '../shared/types.js'
import { DEFAULT_CONFIG, dshHome, migrateLegacyConfig, resolveConfig } from './config.js'
import type { Config, ConfigOverrides } from './config.js'
import { Store } from './store.js'
import { Ingestor } from './ingest.js'
import { TesseractOcr, ExternalOcr, DisabledOcr, OvisOcr, OvisFallbackOcr, discoverOvis } from './ocr.js'
import type { OcrEngine } from './ocr.js'
import { Retriever } from './retrieve.js'
import { AccessController, clearTicket, setTicket } from './acl.js'
import { hashPassword, verifyPassword } from './auth/local.js'
import { EMPTY_POLICY, loadPolicy, permissionsFor } from './auth/policy.js'
import type { GroupPolicy } from './auth/policy.js'
import { MockAdBackend, SambaAdBackend } from './auth/ad.js'
import type { AdBackend } from './auth/ad.js'
import { FolderSource } from './sources/folders.js'
import { GraphClient, syncSharePoint } from './sources/sharepoint.js'
import { knowledgeRoute, parseCookies, HttpError } from './http.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    knowledge: KnowledgeService
  }
}

const SESSION_COOKIE = 'kb_session'
const LOCAL_TTL_MS = 12 * 60 * 60_000
const AD_CONFIG_KEYS = ['realm', 'domainController', 'groupPolicyFile', 'sessionMinutes', 'kinitPath', 'pythonPath'] as const

interface AdFileConfig {
  realm: string
  domainController: string
  groupPolicyFile?: string
  sessionMinutes?: number
  kinitPath?: string
  pythonPath?: string
}

export class KnowledgeService extends Service {
  static inject = ['webServer']

  private readonly baseConfig: Config
  private readonly ready: Promise<void>
  private resolveReady: () => void = () => undefined
  private store!: Store
  private ingestor!: Ingestor
  private retriever!: Retriever
  private access!: AccessController
  private ocr!: OcrEngine
  private ad: AdBackend | undefined
  private policy: GroupPolicy = EMPTY_POLICY
  private adConfig: AdFileConfig | undefined
  private folderSource!: FolderSource
  private overrides: ConfigOverrides = {}
  private syncTimer: NodeJS.Timeout | undefined
  private readonly syncing = new Set<string>()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'knowledge')
    this.baseConfig = {
      ...DEFAULT_CONFIG,
      ...config,
      sharepoint: { ...DEFAULT_CONFIG.sharepoint, ...(config?.sharepoint ?? {}) },
    }
    const route: WebRoute = knowledgeRoute(this)
    ctx.effect(() => ctx.webServer.register(route), 'knowledge: /knowledge route')
    this.ready = new Promise<void>(resolve => { this.resolveReady = resolve })
  }

  protected async [Service.init](): Promise<void> {
    try {
      const directory = this.baseConfig.storageDir || join(dshHome(), 'storages', 'knowledge-v2')
      this.store = new Store(join(directory, 'knowledge.sqlite'), join(directory, 'raw'))
      this.overrides = await this.loadOverrides()
      await this.configureAuth()
      if (this.config().authMode === 'ad') this.store.clearSessions() // tickets do not survive a restart
      this.ocr = await this.buildOcr()
      this.ctx.effect(() => () => { void this.ocr.dispose() }, 'knowledge: OCR worker')
      this.ingestor = new Ingestor({
        store: this.store,
        configForBase: baseId => this.configForBase(baseId),
        ocr: this.ocr,
      })
      this.retriever = new Retriever(this.store, () => this.config(), fetch)
      this.folderSource = new FolderSource(this.store, this.ingestor)
      this.access = new AccessController({
        store: this.store,
        ad: () => this.ad,
        config: () => this.config(),
        entraGroups: this.config().sharepoint.clientId ? user => this.entraGroups(user) : undefined,
      })
      this.startFolderTimer()
    } catch (error) {
      console.error('[dsh-knowledge] initialization failed:', error)
    } finally {
      this.resolveReady()
    }
  }

  async whenReady(): Promise<void> {
    await this.ready
    if (!this.store) throw new HttpError(503, 'Knowledge storage is unavailable')
  }

  // ── configuration ───────────────────────────────────────────────────────

  config(): Config {
    return resolveConfig(resolveConfig(this.baseConfig, this.overrides), null)
  }

  configForBase(baseId: string): Config {
    const base = this.store.getBase(baseId)
    const baseOverrides = (base?.config ?? {}) as ConfigOverrides
    return resolveConfig(resolveConfig(this.baseConfig, this.overrides), baseOverrides)
  }

  private async loadOverrides(): Promise<ConfigOverrides> {
    const raw = this.store.getMeta('config:overrides')
    if (!raw) return migrateLegacyConfig()
    try {
      return JSON.parse(raw) as ConfigOverrides
    } catch {
      return {}
    }
  }

  private async configureAuth(): Promise<void> {
    const config = this.config()
    if (config.authMode !== 'ad') {
      this.ad = undefined
      return
    }
    if (config.adBackend === 'mock' && config.adMockFile) {
      this.ad = undefined
      this.ad = await MockAdBackend.load(config.adMockFile)
      this.policy = config.adGroupPolicyFile ? await loadPolicy(config.adGroupPolicyFile) : EMPTY_POLICY
      return
    }
    const file = config.adConfigPath
    if (!file) throw new Error('authMode is "ad" but adConfigPath is empty')
    const parsed = JSON.parse(await readFile(file, 'utf8')) as AdFileConfig
    this.adConfig = parsed
    this.policy = config.adGroupPolicyFile
      ? await loadPolicy(config.adGroupPolicyFile)
      : parsed.groupPolicyFile ? await loadPolicy(parsed.groupPolicyFile) : EMPTY_POLICY
    this.ad = new SambaAdBackend({
      realm: parsed.realm,
      domainController: parsed.domainController,
      policyGroups: [...new Set([...this.policy.read, ...this.policy.settings, ...this.policy.sync, ...this.policy.models, ...this.policy.policy])],
      kinitPath: parsed.kinitPath,
      pythonPath: parsed.pythonPath,
    })
  }

  private async buildOcr(): Promise<OcrEngine> {
    const config = this.config()
    if (!config.ocrEnabled || config.ocrProvider === 'none') return new DisabledOcr()
    if (config.ocrProvider === 'external') return new ExternalOcr(config.ocrEndpoint, config.ocrApiKey)
    if (config.ocrProvider === 'ovis') {
      const discovered = await discoverOvis(dshHome())
      const python = config.ovisPython || discovered?.python
      const packageDir = config.ovisPackageDir || discovered?.packageDir
      const modelDir = config.ovisModelDir || discovered?.modelDir
      if (python && packageDir && modelDir) {
        const primary = new OvisOcr({
          python,
          packageDir,
          modelDir,
          timeoutMs: Math.max(30, config.ovisTimeoutSeconds) * 1000,
          startupTimeoutMs: Math.max(30, config.ovisStartupTimeoutSeconds) * 1000,
          dpi: config.ovisDpi,
        })
        const fallback = config.ocrFallback === 'external'
          ? new ExternalOcr(config.ocrEndpoint, config.ocrApiKey)
          : config.ocrFallback === 'tesseract' ? new TesseractOcr(this.modelCacheDir()) : undefined
        if (!fallback) return primary
        return new OvisFallbackOcr({
          primary,
          fallback,
          cooldownMs: Math.max(0, config.ocrFallbackCooldownSeconds) * 1000,
          minFreeMiB: Math.max(0, config.ovisMinFreeMiB),
        })
      }
      console.warn('[dsh-knowledge] OvisOCR3 was selected but no managed install was found; using tesseract')
    }
    return new TesseractOcr(this.modelCacheDir())
  }

  private modelCacheDir(): string {
    const config = this.config()
    return config.localModelCacheDir || join(dshHome(), 'cache', 'dsh-knowledge', 'local-models')
  }

  private startFolderTimer(): void {
    const seconds = Math.max(10, this.config().folderSyncSeconds)
    this.syncTimer = setInterval(() => {
      const bases = this.store.listBases().filter(base => base.kind === 'folder')
      for (const base of bases) void this.syncFolderQuietly(base.id)
    }, seconds * 1000)
    this.syncTimer.unref()
  }

  private async syncFolderQuietly(baseId: string): Promise<void> {
    if (this.syncing.has(baseId)) return
    this.syncing.add(baseId)
    try {
      const base = this.store.getBase(baseId)
      if (base?.source?.kind !== 'folder') return
      await this.folderSource.sync(baseId, base.source.root)
      this.retriever.invalidate(baseId)
    } catch (error) {
      console.error(`[dsh-knowledge] folder sync failed for ${baseId}:`, error)
    } finally {
      this.syncing.delete(baseId)
    }
  }

  // ── auth ────────────────────────────────────────────────────────────────

  private user(req: IncomingMessage): SessionUser | undefined {
    if (this.config().authMode === 'none') {
      return { id: 'local-admin', name: 'Local admin', kind: 'local', groups: [], permissions: ['read', 'settings', 'sync', 'models', 'policy'] }
    }
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    if (!token) return undefined
    const session = this.store.getSession(token)
    if (!session) return undefined
    return { id: session.userId, name: session.name, kind: session.kind, groups: session.groups, permissions: session.permissions }
  }

  authStatus(req: IncomingMessage): AuthStatus {
    const config = this.config()
    const user = this.user(req)
    return {
      mode: config.authMode,
      signedIn: user !== undefined,
      user: user ? { id: user.id, name: user.name, kind: user.kind, groups: user.groups, permissions: user.permissions } : undefined,
      canConfigure: user ? user.permissions.includes('settings') || user.permissions.includes('policy') : false,
    }
  }

  requirePermission(req: IncomingMessage, permission: string): SessionUser {
    const config = this.config()
    const user = this.user(req)
    if (!user) throw new HttpError(401, 'Sign in to continue')
    if (config.authMode === 'none') return user
    if (!user.permissions.includes(permission)) throw new HttpError(403, `Your account lacks the "${permission}" permission`)
    return user
  }

  private requireRead(req: IncomingMessage): SessionUser {
    const config = this.config()
    const user = this.user(req)
    if (!user) throw new HttpError(401, 'Sign in to continue')
    if (config.authMode !== 'none' && !user.permissions.includes('read')) {
      throw new HttpError(403, 'Your account is not in a reading group')
    }
    return user
  }

  async login(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>): Promise<AuthStatus> {
    const config = this.config()
    if (config.authMode === 'none') throw new HttpError(400, 'Authentication is disabled')
    const password = String(body.password ?? '')
    const username = String(body.username ?? '')
    let user: SessionUser
    if (config.authMode === 'local') {
      const stored = this.store.getMeta('admin:hash')
      if (!stored) throw new HttpError(401, 'No admin password is configured yet')
      if (!verifyPassword(password, stored)) throw new HttpError(401, 'Incorrect password')
      user = { id: 'local-admin', name: 'Local admin', kind: 'local', groups: [], permissions: ['read', 'settings', 'sync', 'models', 'policy'] }
    } else {
      if (!this.ad) throw new HttpError(503, 'Active Directory is not available')
      const { principal, ticket } = await this.ad.login(username, password)
      const groups = await this.ad.groups(ticket)
      const permissions = permissionsFor(groups, this.policy)
      if (!permissions.length) {
        await this.ad.dispose(ticket)
        throw new HttpError(403, 'Your account is not in a knowledge group')
      }
      user = { id: principal, name: principal, kind: 'ad', groups, permissions }
      setTicket(user.id, ticket)
    }
    const ttl = config.authMode === 'ad' ? Math.max(1, Number(this.adConfig?.sessionMinutes ?? 10)) * 60_000 : LOCAL_TTL_MS
    const token = this.store.createSession({ id: user.id, name: user.name, kind: user.kind, groups: user.groups, permissions: user.permissions }, ttl)
    this.store.audit(user.id, 'sign-in', { mode: config.authMode })
    res.setHeader('set-cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}`)
    const login: AuthStatus = {
      mode: config.authMode,
      signedIn: true,
      user: { id: user.id, name: user.name, kind: user.kind, groups: user.groups, permissions: user.permissions },
      canConfigure: user.permissions.includes('settings') || user.permissions.includes('policy'),
    }
    return login
  }

  /** True when no admin password exists yet and the first one may be set. */
  bootstrapAllowed(req: IncomingMessage): boolean {
    return this.config().authMode === 'local' && this.store.getMeta('admin:hash') === undefined && this.user(req) === undefined
  }

  async logout(req: IncomingMessage, res: ServerResponse): Promise<{ signedOut: boolean }> {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    if (token) {
      const session = this.store.getSession(token)
      if (session?.kind === 'ad' && this.ad) {
        clearTicket(session.userId)
      }
      this.store.deleteSession(token)
    }
    res.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`)
    return { signedOut: true }
  }

  private async entraGroups(user: SessionUser): Promise<string[]> {
    const config = this.config()
    if (!config.sharepoint.clientId) return []
    const client = new GraphClient(config.sharepoint)
    const profile = await client.get<{ id?: string }>(`/users/${encodeURIComponent(user.id)}?$select=id`)
    if (!profile.id) return []
    const membership = await client.get<{ value?: Array<{ id: string }> }>(`/users/${encodeURIComponent(profile.id)}/transitiveMemberOf/microsoft.graph.group?$select=id`)
    return (membership.value ?? []).map(group => group.id)
  }

  // ── status & settings ───────────────────────────────────────────────────

  status(req: IncomingMessage): { version: string; auth: AuthStatus; stats: ServerStats } {
    return { version: '2.0.0', auth: this.authStatus(req), stats: this.store.stats() }
  }

  stats(): ServerStats {
    return this.store.stats()
  }

  settings(): Record<string, unknown> {
    const config = this.config()
    const redacted = { ...config } as Record<string, unknown>
    redacted.embeddingApiKey = config.embeddingApiKey ? '••••' : ''
    redacted.rerankApiKey = config.rerankApiKey ? '••••' : ''
    redacted.sharepoint = { ...config.sharepoint, clientSecret: config.sharepoint.clientSecret ? '••••' : '' }
    delete redacted.adMockFile
    return {
      ...redacted,
      admin: { hasPassword: this.store.getMeta('admin:hash') !== undefined },
      runtimeStorage: this.baseConfig.storageDir || join(dshHome(), 'storages', 'knowledge-v2'),
    }
  }

  async updateSettings(req: IncomingMessage, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const current = this.config()
    const bootstrap = !this.store.getMeta('admin:hash') && current.authMode === 'local'
    if (!this.user(req) && !bootstrap) throw new HttpError(401, 'Sign in to continue')

    const next: ConfigOverrides = { ...this.overrides }
    const numberFields = ['chunkSize', 'chunkOverlap', 'topK', 'embeddingBatchSize', 'similarityThreshold', 'rrfVectorWeight', 'folderSyncSeconds', 'ocrMinTextChars', 'ovisTimeoutSeconds', 'ovisDpi', 'ovisStartupTimeoutSeconds', 'ovisMinFreeMiB', 'ocrFallbackCooldownSeconds'] as const
    for (const field of numberFields) {
      if (typeof body[field] === 'number' && Number.isFinite(body[field])) (next as Record<string, unknown>)[field] = body[field]
    }
    const stringFields = ['embeddingBaseUrl', 'embeddingModel', 'embeddingApiKey', 'rerankModel', 'rerankBaseUrl', 'rerankApiKey', 'ocrProvider', 'ocrEndpoint', 'ocrApiKey', 'ocrLanguage', 'searchMode', 'aclMode', 'authMode', 'adBackend', 'adMockFile', 'adConfigPath', 'adGroupPolicyFile', 'ovisPython', 'ovisPackageDir', 'ovisModelDir', 'ocrFallback'] as const
    for (const field of stringFields) {
      if (typeof body[field] === 'string') (next as Record<string, unknown>)[field] = body[field]
    }
    const booleanFields = ['keepInternalMarkdown', 'ocrEnabled'] as const
    for (const field of booleanFields) {
      if (typeof body[field] === 'boolean') (next as Record<string, unknown>)[field] = body[field]
    }
    if (body.sharepoint && typeof body.sharepoint === 'object') {
      const sp = body.sharepoint as Record<string, unknown>
      next.sharepoint = {
        tenantId: typeof sp.tenantId === 'string' ? sp.tenantId : current.sharepoint.tenantId,
        clientId: typeof sp.clientId === 'string' ? sp.clientId : current.sharepoint.clientId,
        clientSecret: typeof sp.clientSecret === 'string' && sp.clientSecret !== '••••' ? sp.clientSecret : current.sharepoint.clientSecret,
        baseUrl: typeof sp.baseUrl === 'string' ? sp.baseUrl : current.sharepoint.baseUrl,
        tokenUrl: typeof sp.tokenUrl === 'string' ? sp.tokenUrl : current.sharepoint.tokenUrl,
      }
    }
    if (typeof body.adminPassword === 'string' && body.adminPassword) {
      this.store.setMeta('admin:hash', hashPassword(body.adminPassword))
      if (!next.authMode && current.authMode === 'none') next.authMode = 'local'
    }
    const modeChanged = (next.authMode ?? current.authMode) !== current.authMode
    const previous = this.overrides
    this.overrides = next
    try {
      await this.configureAuth()
    } catch (error) {
      this.overrides = previous
      await this.configureAuth().catch(() => undefined)
      throw error
    }
    this.store.setMeta('config:overrides', JSON.stringify(next))
    if (modeChanged) {
      this.store.clearSessions()
      this.store.audit('system', 'auth-mode-change', { mode: next.authMode })
    }
    this.ocr = await this.buildOcr()
    if (this.ingestor) {
      this.ingestor = new Ingestor({ store: this.store, configForBase: baseId => this.configForBase(baseId), ocr: this.ocr })
    }
    this.store.audit(this.user(req)?.id ?? 'bootstrap', 'settings-update')
    return this.settings()
  }

  // ── bases & documents ───────────────────────────────────────────────────

  listBases(req: IncomingMessage): BaseSummary[] {
    this.requireRead(req)
    return this.store.listBases()
  }

  async createBase(req: IncomingMessage, body: Record<string, unknown>): Promise<BaseSummary> {
    const name = String(body.name ?? '').trim()
    if (!name || name.length > 120) throw new HttpError(400, 'A base name is required (max 120 characters)')
    const kind = body.kind === 'folder' || body.kind === 'sharepoint' ? body.kind : 'internal'
    let source: BaseSource | null = null
    const rawSource = body.source as Record<string, unknown> | undefined
    if (kind === 'folder') {
      const root = String(rawSource?.root ?? '').trim()
      if (!root) throw new HttpError(400, 'A folder path is required')
      const info = await stat(root).catch(() => undefined)
      if (!info?.isDirectory()) throw new HttpError(400, 'The folder path is not a readable directory')
      const smbRaw = rawSource?.smb as Record<string, unknown> | undefined
      const smb = smbRaw && typeof smbRaw.server === 'string' && typeof smbRaw.share === 'string'
        ? { server: smbRaw.server, share: smbRaw.share, prefix: String(smbRaw.prefix ?? '') }
        : undefined
      source = { kind: 'folder', root, smb }
    } else if (kind === 'sharepoint') {
      const siteId = String(rawSource?.siteId ?? '')
      const driveId = String(rawSource?.driveId ?? '')
      if (!siteId || !driveId) throw new HttpError(400, 'SharePoint bases need a site id and drive id (resolve a site URL first)')
      source = { kind: 'sharepoint', siteId, driveId, siteUrl: typeof rawSource?.siteUrl === 'string' ? rawSource.siteUrl : undefined }
    }
    const shared = body.shared === true
    const base = this.store.createBase(name, kind, source, shared ? { shared: true } : {})
    if (kind === 'folder') void this.syncFolderQuietly(base.id)
    this.store.audit(this.user(req)?.id ?? 'local', 'base-create', { name, kind })
    return this.store.listBases().find(candidate => candidate.id === base.id)!
  }

  deleteBase(req: IncomingMessage, baseId: string): { deleted: boolean } {
    const base = this.store.getBase(baseId)
    if (!base) throw new HttpError(404, 'Base not found')
    this.store.deleteBase(baseId)
    this.retriever.invalidate(baseId)
    this.store.audit(this.user(req)?.id ?? 'local', 'base-delete', { baseId })
    return { deleted: true }
  }

  updateBase(req: IncomingMessage, baseId: string, body: Record<string, unknown>): BaseSummary {
    const base = this.store.getBase(baseId)
    if (!base) throw new HttpError(404, 'Base not found')
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : base.name
    const config = { ...base.config }
    if (typeof body.shared === 'boolean') {
      if (body.shared) config.shared = true
      else delete config.shared
    }
    this.store.updateBase(baseId, { name, config })
    this.access.clear()
    this.store.audit(this.user(req)?.id ?? 'local', 'base-update', { baseId, shared: config.shared === true })
    return this.store.listBases().find(candidate => candidate.id === baseId)!
  }

  async listDocuments(req: IncomingMessage, baseId: string): Promise<DocumentSummary[]> {
    const user = this.requireRead(req)
    if (!this.store.getBase(baseId)) throw new HttpError(404, 'Base not found')
    const documents = this.store.listDocuments(baseId)
    if (this.config().authMode !== 'ad') return documents
    const allowed = await this.access.allowed(user, documents.map(doc => doc.id))
    return documents.filter(doc => allowed.has(doc.id))
  }

  async importDocument(req: IncomingMessage, baseId: string, body: Record<string, unknown>): Promise<IngestReport> {
    const base = this.store.getBase(baseId)
    if (!base) throw new HttpError(404, 'Base not found')
    this.retriever.invalidate(baseId)
    if (typeof body.path === 'string' && body.path) {
      const info = await stat(body.path).catch(() => undefined)
      if (!info?.isFile()) throw new HttpError(400, 'The import path is not a file')
      const report = await this.ingestor.ingestPath(baseId, body.path, String(body.name ?? body.path.split(/[\\/]/).pop()))
      this.store.audit(this.user(req)?.id ?? 'local', 'import-path', { baseId, path: body.path })
      return report
    }
    const name = String(body.name ?? '').trim()
    const data = typeof body.data === 'string' ? body.data : ''
    if (!name || !data) throw new HttpError(400, 'Provide a file name and base64 data, or a path')
    const buffer = Buffer.from(data, 'base64')
    if (!buffer.length) throw new HttpError(400, 'The uploaded file is empty')
    if (buffer.length > 32 * 1024 * 1024) throw new HttpError(413, 'Files larger than 32 MB are not supported')
    const report = await this.ingestor.ingestUpload(baseId, name, buffer)
    this.store.audit(this.user(req)?.id ?? 'local', 'import-upload', { baseId, name, status: report.status })
    return report
  }

  deleteDocument(req: IncomingMessage, documentId: string): { deleted: boolean } {
    const doc = this.store.getDocument(documentId)
    if (!doc) throw new HttpError(404, 'Document not found')
    this.store.deleteDocument(documentId)
    this.retriever.invalidate(doc.baseId)
    return { deleted: true }
  }

  async syncBase(req: IncomingMessage, baseId: string): Promise<unknown> {
    const base = this.store.getBase(baseId)
    if (!base) throw new HttpError(404, 'Base not found')
    if (base.source?.kind === 'folder') {
      const report = await this.folderSource.sync(baseId, base.source.root)
      this.retriever.invalidate(baseId)
      return report
    }
    if (base.source?.kind === 'sharepoint') {
      const config = this.config()
      const client = new GraphClient(config.sharepoint)
      const report = await syncSharePoint(this.store, this.ingestor, baseId, base.source, client)
      this.retriever.invalidate(baseId)
      return report
    }
    throw new HttpError(400, 'Internal bases import files directly; there is nothing to sync')
  }

  // ── search & reading ────────────────────────────────────────────────────

  async search(req: IncomingMessage, baseId: string, body: Record<string, unknown>): Promise<SearchResponse> {
    const user = this.requireRead(req)
    const query = String(body.query ?? '').trim()
    if (!query) throw new HttpError(400, 'A query is required')
    const config = this.config()
    const topK = Math.min(50, Math.max(1, Number(body.topK ?? config.topK)))
    const baseIds = baseId ? [baseId] : this.store.listBases().map(base => base.id)
    if (baseId && !this.store.getBase(baseId)) throw new HttpError(404, 'Base not found')
    const requested = typeof body.mode === 'string' ? body.mode : config.searchMode
    const mode = (requested === 'lexical' || requested === 'vector' || requested === 'hybrid' ? requested : 'auto') as 'auto' | 'lexical' | 'vector' | 'hybrid'
    const response = await this.retriever.search(
      { query, baseIds, topK, mode, aclMode: config.aclMode },
      config.authMode === 'ad' ? async documentIds => this.access.allowed(user, documentIds) : undefined,
    )
    this.store.audit(user.id, 'search', { query: query.slice(0, 200), hits: response.hits.length })
    return response
  }

  async documentViewer(req: IncomingMessage, documentId: string): Promise<Record<string, unknown>> {
    const user = this.requireRead(req)
    const doc = this.store.getDocument(documentId)
    if (!doc) throw new HttpError(404, 'Document not found')
    if (this.config().authMode === 'ad') {
      const allowed = await this.access.allowed(user, [documentId])
      if (!allowed.has(documentId)) throw new HttpError(403, 'You do not have access to this document')
    }
    const markdown = this.store.getMarkdown(documentId)
    return {
      document: {
        id: doc.id, baseId: doc.baseId, title: doc.title, relPath: doc.relPath, mime: doc.mime,
        status: doc.status, pages: doc.pages, chunks: doc.chunkCount, revision: doc.revision,
      },
      markdown: markdown?.markdown ?? '',
      revision: markdown?.revision ?? doc.revision,
      chunks: this.store.chunksForDocument(documentId).map(chunk => ({
        id: chunk.id, index: chunk.index, heading: chunk.heading,
        pageStart: chunk.pageStart, pageEnd: chunk.pageEnd,
        charStart: chunk.charStart, charEnd: chunk.charEnd, sha256: chunk.sha256,
      })),
    }
  }

  async sendRaw(req: IncomingMessage, res: ServerResponse, documentId: string): Promise<void> {
    const doc = this.store.getDocument(documentId)
    if (!doc) throw new HttpError(404, 'Document not found')
    if (this.config().authMode === 'ad') {
      const user = this.requireRead(req)
      const allowed = await this.access.allowed(user, [documentId])
      if (!allowed.has(documentId)) throw new HttpError(403, 'You do not have access to this document')
    }
    const base = this.store.getBase(doc.baseId)
    let data: Uint8Array | undefined
    if (base?.source?.kind === 'folder') {
      try {
        data = new Uint8Array(await readFile(join(base.source.root, doc.relPath)))
      } catch {
        data = undefined
      }
    }
    if (!data) {
      const path = await this.ingestor.rawPath(documentId)
      if (path) data = new Uint8Array(await readFile(path))
    }
    if (!data) throw new HttpError(404, 'The original source is not available')
    res.writeHead(200, {
      'content-type': doc.mime || 'application/octet-stream',
      'content-length': data.byteLength,
      'content-disposition': `inline; filename="${encodeURIComponent(doc.title)}"`,
      'cache-control': 'no-store',
    })
    res.end(Buffer.from(data))
  }

  async sendMarkdown(req: IncomingMessage, res: ServerResponse, documentId: string): Promise<void> {
    const view = await this.documentViewer(req, documentId)
    const markdown = String(view.markdown ?? '')
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' })
    res.end(markdown)
  }

  // ── tool surface (runs inside this Harness, owner-scoped) ───────────────

  async toolSearch(query: string, baseId?: string, topK?: number): Promise<SearchResponse> {
    const config = this.config()
    const baseIds = baseId ? [baseId] : this.store.listBases().map(base => base.id)
    return this.retriever.search({
      query,
      baseIds,
      topK: Math.min(50, Math.max(1, topK ?? config.topK)),
      mode: 'auto',
    })
  }

  toolListBases(): BaseSummary[] {
    return this.store.listBases()
  }

  async toolRead(citation: string, offset = 0): Promise<string> {
    const url = new URL(citation, 'http://dsh.internal')
    const match = /^\/knowledge\/documents\/([^/]+)\/markdown\/[^/]+$/.exec(url.pathname)
    if (!match) throw new Error('Use a citation produced by knowledge_search')
    const documentId = decodeURIComponent(match[1]!)
    const document = this.store.getDocument(documentId)
    if (!document) throw new Error('The cited document no longer exists')
    const markdown = this.store.getMarkdown(documentId)?.markdown ?? ''
    const chunkId = url.searchParams.get('chunk')
    if (chunkId) {
      const chunk = this.store.getChunk(chunkId)
      if (chunk) {
        const from = Math.max(0, chunk.charStart - 400)
        return markdown.slice(from, Math.min(markdown.length, chunk.charEnd + 1200))
      }
    }
    const from = Math.max(0, Math.trunc(offset))
    return markdown.slice(from, from + 16_000)
  }

  async resolveSharePoint(body: Record<string, unknown>): Promise<{ siteId: string; driveId: string }> {
    const siteUrl = String(body.siteUrl ?? '')
    if (!siteUrl) throw new HttpError(400, 'Enter a SharePoint site URL')
    const client = new GraphClient(this.config().sharepoint)
    return client.resolveDrive(siteUrl)
  }
}

/** Marker used by the loader to keep the import graph stable. */
export const SERVICE_NAME = 'knowledge'

export default KnowledgeService

export { HttpError }
