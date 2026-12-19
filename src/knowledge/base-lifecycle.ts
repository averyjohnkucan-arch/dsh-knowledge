import { basename, extname } from 'node:path'
import { clearsBaseSetting } from './domain.js'
import { ConflictError, NotFoundError } from './service-errors.js'
import type { Store } from './store.js'
import type { BaseConfig, CreateBaseRequest, KnowledgeBase, SharePointResolvedDrive } from './types.js'

interface LibraryHost {
  store(): Store
  validate(store: Store, config?: BaseConfig): void
  resolveSharePoint(target: string): Promise<SharePointResolvedDrive>
  publishGroupedBase(store: Store, base: KnowledgeBase): Promise<void>
  requireLocalUpload(id: string): void
  withBaseWriteLock<T>(id: string, work: () => Promise<T>): Promise<T>
}

/** Fallback auto-base name; a file hint gives a friendlier name. */
const AUTO_BASE_NAME = 'Knowledge'
/** Profile-wide imports never adopt a private library or a drive mirror. */
export function eligibleUploadDefault(base: KnowledgeBase): boolean {
  return !base.config?.sharepoint && (!base.config?.ownerId || base.config.shared === true)
}

/** Sentinel key serializing concurrent first-drop default-base creation. */
const DEFAULT_BASE_LOCK_KEY = '\u0000default-base'

/** A friendly base name from the first dropped file, or the generic fallback. */
function autoBaseName(fileName?: string): string {
  if (fileName === undefined || fileName.trim() === '') return AUTO_BASE_NAME
  const stem = basename(fileName, extname(fileName)).trim()
  const cleaned = stem.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 120) : AUTO_BASE_NAME
}

/** Drop empty-string config fields so a base only stores real overrides. */
export function compactBaseConfig(config: BaseConfig): BaseConfig {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') {
      if (!clearsBaseSetting(key, value)) next[key] = value
    } else if (typeof value === 'boolean') {
      next[key] = value
    } else if (value != null && (Number.isFinite(value) || typeof value === 'object')) {
      next[key] = value
    }
  }
  return next as BaseConfig
}

// Keep creation and default selection under the same per-service lock as
// updates and restore. Store resolution stays lazy across startup and stop.
export class BaseLifecycle {
  constructor(private readonly host: LibraryHost) {}

  async prepareBase(request: CreateBaseRequest): Promise<KnowledgeBase> {
    const name = request.name.trim()
    if (name.length === 0) throw new Error('base name is required')
    const now = Date.now()
    const store = this.host.store()
    const group = request.group?.trim()
    // Resolve the graph target before any durable write: a bad URL/UPN or
    // missing app credentials must not leave an empty half-created base.
    let config = request.config
    this.host.validate(store, config)
    const graphTarget = request.sharepoint?.target?.trim()
    if (graphTarget !== undefined && graphTarget !== '') {
      const resolved = await this.host.resolveSharePoint(graphTarget)
      config = {
        ...(config ?? {}),
        sharepoint: {
          target: resolved.target,
          siteId: resolved.siteId,
          driveId: resolved.driveId,
          oneDrive: resolved.oneDrive,
        },
      }
    }
    const base: KnowledgeBase = {
      id: crypto.randomUUID(),
      name,
      description: request.description?.trim() ?? '',
      ...(group !== undefined && group.length > 0 ? { group } : {}),
      ...(config !== undefined ? { config: compactBaseConfig(config) } : {}),
      createdAt: now,
      updatedAt: now,
    }
    return base
  }

  async createBase(request: CreateBaseRequest): Promise<KnowledgeBase> {
    const store = this.host.store()
    const base = await this.prepareBase(request)
    await this.host.publishGroupedBase(store, base)
    // The first local base a user creates becomes the drop target: a later
    // import with no explicit selection lands here instead of silently
    // creating another library.
    if (eligibleUploadDefault(base) && this.getDefaultBaseId() === undefined) await store.setDefaultBaseId(base.id)
    return base
  }

  /** Base that receives imports made without an explicit base selection. */
  getDefaultBaseId(): string | undefined {
    const store = this.host.store()
    const id = store.getDefaultBaseId()
    const base = id === undefined ? undefined : store.getBase(id)
    return base && eligibleUploadDefault(base) ? id : undefined
  }

  /** Set (or clear, with `undefined`) the default import base. */
  async setDefaultBase(baseId: string | undefined): Promise<KnowledgeBase | undefined> {
    const store = this.host.store()
    if (baseId === undefined) {
      await store.setDefaultBaseId(undefined)
      return undefined
    }
    const base = store.getBase(baseId)
    if (base === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    this.host.requireLocalUpload(baseId)
    if (!eligibleUploadDefault(base)) throw new ConflictError('A private base cannot be the profile upload default.')
    await store.setDefaultBaseId(baseId)
    return base
  }

  /**
   * Resolve the base a base-less import should use, creating and persisting a
   * default base when none exists. The name hint is usually the dropped file
   * name; `Knowledge` is the fallback.
   */
  async ensureDefaultBase(nameHint?: string): Promise<{ base: KnowledgeBase; created: boolean }> {
    // Serialize the read-then-create section: two files dropped at once on a
    // fresh install must land in ONE auto-created base, not two libraries
    // racing to become the default.
    return this.host.withBaseWriteLock(DEFAULT_BASE_LOCK_KEY, async () => {
      const store = this.host.store()
      const configuredId = store.getDefaultBaseId()
      const configured = configuredId === undefined ? undefined : store.getBase(configuredId)
      if (configured && eligibleUploadDefault(configured)) return { base: configured, created: false }
      // Heal a default pointing at a deleted base before creating the successor.
      if (configuredId !== undefined) await store.setDefaultBaseId(undefined)
      const base = await this.createBase({ name: autoBaseName(nameHint) })
      return { base, created: true }
    })
  }
}
