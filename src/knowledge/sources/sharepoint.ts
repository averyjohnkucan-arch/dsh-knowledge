/**
 * SharePoint (Microsoft Graph) source: app-only token, delta sync over the
 * site's default drive, download and ingest of supported files, and
 * permission snapshots per item for per-user retrieval.
 *
 * The HTTP client is injectable so tests can run against a fixture server and
 * deployments can route through a proxy.
 * @module dsh-knowledge/knowledge/sources/sharepoint
 */

import { createHash } from 'node:crypto'
import type { SharePointConfig } from '../config.js'
import type { SharePointSource } from '../../shared/types.js'
import type { Ingestor } from '../ingest.js'
import type { Store } from '../store.js'
import { isSupported } from '../parse.js'

const GRAPH = 'https://graph.microsoft.com/v1.0'

export class GraphClient {
  private cached: { token: string; expiresAt: number } | undefined

  constructor(
    private readonly config: SharePointConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async token(): Promise<string> {
    if (this.cached && this.cached.expiresAt > Date.now() + 60_000) return this.cached.token
    if (!this.config.tenantId || !this.config.clientId || !this.config.clientSecret) {
      throw new Error('SharePoint is not configured (tenantId, clientId, clientSecret)')
    }
    const tokenUrl = this.config.tokenUrl
      || `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenantId)}/oauth2/v2.0/token`
    const response = await this.fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        scope: 'https://graph.microsoft.com/.default',
      }).toString(),
    })
    if (!response.ok) throw new Error(`SharePoint sign-in failed (${response.status})`)
    const body = (await response.json()) as { access_token?: string; expires_in?: number }
    if (!body.access_token) throw new Error('SharePoint sign-in returned no token')
    this.cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 }
    return body.access_token
  }

  private graph(): string {
    return (this.config.baseUrl || GRAPH).replace(/\/+$/, '')
  }

  async get<T>(path: string): Promise<T> {
    const token = await this.token()
    const response = await this.fetchImpl(/^https?:\/\//i.test(path) ? path : `${this.graph()}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`Graph ${path} failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`)
    }
    return (await response.json()) as T
  }

  async download(itemId: string, driveId: string): Promise<{ data: Uint8Array; name: string }> {
    const token = await this.token()
    const response = await this.fetchImpl(`${this.graph()}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'follow',
    })
    if (!response.ok) throw new Error(`SharePoint download failed (${response.status})`)
    return { data: new Uint8Array(await response.arrayBuffer()), name: itemId }
  }

  /**
   * Resolve a SharePoint site URL or a OneDrive target to its drive.
   * OneDrive targets: a UPN (`alice@contoso.com`) or a personal-site URL
   * (`https://contoso-my.sharepoint.com/personal/alice_contoso_com`).
   */
  async resolveDrive(target: string): Promise<{ siteId: string; driveId: string; oneDrive?: boolean }> {
    const upn = oneDriveUpn(target)
    if (upn) {
      const drive = await this.get<{ id: string }>(`/users/${encodeURIComponent(upn)}/drive`)
      return { siteId: `onedrive:${upn}`, driveId: drive.id, oneDrive: true }
    }
    const url = new URL(target)
    const sitePath = url.pathname.replace(/\/+$/, '')
    const site = await this.get<{ id: string }>(`/sites/${encodeURIComponent(url.hostname)}:${sitePath || '/'}:/`)
    const drive = await this.get<{ id: string }>(`/sites/${encodeURIComponent(site.id)}/drive`)
    return { siteId: site.id, driveId: drive.id }
  }
}

interface GraphDriveItem {
  id: string
  name?: string
  size?: number
  eTag?: string
  file?: { mimeType?: string }
  folder?: unknown
  deleted?: unknown
  parentReference?: { path?: string }
  lastModifiedDateTime?: string
}

interface GraphDeltaPage {
  value?: GraphDriveItem[]
  nextLink?: string
  deltaLink?: string
}

interface GraphPermission {
  roles?: string[]
  grantedToV2?: { user?: { id?: string }; group?: { id?: string } }
  grantedToIdentitiesV2?: Array<{ user?: { id?: string }; group?: { id?: string } }>
}

export interface SharePointSyncReport {
  created: number
  updated: number
  deleted: number
  failed: number
  items: Array<{ path: string; action: string; error?: string }>
}

export async function syncSharePoint(
  store: Store,
  ingestor: Ingestor,
  baseId: string,
  source: SharePointSource,
  client: GraphClient,
): Promise<SharePointSyncReport> {
  const report: SharePointSyncReport = { created: 0, updated: 0, deleted: 0, failed: 0, items: [] }
  const tokenKey = `sp:${baseId}:delta`
  const storedToken = store.getMeta(tokenKey)
  let path = `/drives/${encodeURIComponent(source.driveId)}/root/delta${storedToken ? `?token=${encodeURIComponent(storedToken)}` : ''}`
  let deltaLink: string | undefined

  while (path) {
    const page = await client.get<GraphDeltaPage>(path)
    for (const item of page.value ?? []) {
      const relPath = relPathOf(item)
      if (!relPath) continue
      if (item.deleted) {
        const doc = store.findDocument(baseId, relPath)
        if (doc) {
          store.deleteDocument(doc.id)
          report.deleted++
          report.items.push({ path: relPath, action: 'deleted' })
        }
        continue
      }
      if (item.folder || !item.file || !item.name || !isSupported(item.name)) continue
      try {
        const download = await client.download(item.id, source.driveId)
        const result = await ingestor.ingestUpload(baseId, item.name, download.data)
        const doc = store.getDocument(result.documentId)
        if (doc) {
          const permissions = await client.get<{ value?: GraphPermission[] }>(
            `/drives/${encodeURIComponent(source.driveId)}/items/${encodeURIComponent(item.id)}/permissions`,
          )
          store.replaceAcl(doc.id, aclEntries(permissions.value ?? []))
        }
        if (result.status === 'failed') {
          report.failed++
          report.items.push({ path: relPath, action: 'failed', error: result.error })
        } else {
          const action = result.status === 'unchanged' ? 'unchanged' : 'created'
          if (action === 'created') report.created++
          report.items.push({ path: relPath, action })
        }
      } catch (error) {
        report.failed++
        report.items.push({ path: relPath, action: 'failed', error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (page.nextLink) {
      path = page.nextLink
    } else {
      deltaLink = page.deltaLink
      path = ''
    }
  }
  if (deltaLink) {
    const token = new URL(deltaLink).searchParams.get('token') ?? new URL(deltaLink).searchParams.get('$deltaToken')
    if (token) store.setMeta(tokenKey, token)
  }
  return report
}

/** OneDrive UPN from a bare address or a personal-site URL, else undefined. */
function oneDriveUpn(target: string): string | undefined {
  if (/^[^/@\s]+@[^/@\s]+\.[^/@\s]+$/.test(target)) return target
  const match = /-my\.sharepoint\.com\/personal\/([^/?#]+)/i.exec(target)
  if (!match) return undefined
  const tail = match[1]!.replace(/\/$/, '')
  // Personal site paths encode alice_contoso_com for alice@contoso.com.
  const parts = tail.split('_')
  if (parts.length < 3) return undefined
  return `${parts[0]}@${parts.slice(1, -1).join('')}.${parts[parts.length - 1]}`
}

function relPathOf(item: GraphDriveItem): string | undefined {
  if (!item.name) return undefined
  const parent = item.parentReference?.path ?? ''
  const marker = parent.indexOf(':')
  const inner = marker >= 0 ? parent.slice(marker + 1) : parent
  const clean = inner.replace(/^\/+|\/+$/g, '')
  return clean ? `${clean}/${item.name}` : item.name
}

function aclEntries(permissions: GraphPermission[]): Array<{ kind: 'user' | 'group'; principal: string; permission: string }> {
  const entries: Array<{ kind: 'user' | 'group'; principal: string; permission: string }> = []
  for (const permission of permissions) {
    const role = roleOf(permission.roles ?? [])
    if (!role) continue
    const identities = [
      ...(permission.grantedToIdentitiesV2 ?? []),
      ...(permission.grantedToV2 ? [permission.grantedToV2] : []),
    ]
    for (const identity of identities) {
      if (identity.user?.id) entries.push({ kind: 'user', principal: identity.user.id, permission: role })
      if (identity.group?.id) entries.push({ kind: 'group', principal: identity.group.id, permission: role })
    }
  }
  return entries
}

function roleOf(roles: string[]): 'read' | 'write' | 'full' | undefined {
  if (roles.includes('owner') || roles.includes('fullControl')) return 'full'
  if (roles.includes('write')) return 'write'
  if (roles.includes('read')) return 'read'
  return undefined
}

export function itemDigest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}
