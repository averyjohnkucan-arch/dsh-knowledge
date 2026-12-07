/**
 * Per-user access control for retrieval.
 *
 * Folder sources are checked live against the file server with the signed-in
 * user's Kerberos ticket (SMB3, signing + encryption, digest-verified), so a
 * permission change on the share is honored by the next search. Results are
 * cached briefly per user/document. SharePoint sources use the ACL snapshot
 * recorded at sync time, matched against the user's account and groups.
 * @module dsh-knowledge/knowledge/acl
 */

import type { SessionUser } from '../shared/types.js'
import type { AdBackend, Probe } from './auth/ad.js'
import type { Config } from './config.js'
import type { Store } from './store.js'

const CACHE_MS = 60_000

export interface AclDeps {
  store: Store
  ad: () => AdBackend | undefined
  config: () => Config
  /** Entra group ids for a user, when SharePoint ACLs are in play. */
  entraGroups?: (user: SessionUser) => Promise<string[]>
}

export class AccessController {
  private readonly cache = new Map<string, { allowed: boolean; until: number }>()

  constructor(private readonly deps: AclDeps) {}

  /** Drop cached decisions (base visibility or ACL source changed). */
  clear(): void {
    this.cache.clear()
  }

  /** Resolve which of `documentIds` the user may read. */
  async allowed(user: SessionUser, documentIds: string[]): Promise<Set<string>> {
    const config = this.deps.config()
    if (config.authMode !== 'ad') return new Set(documentIds)

    const allowed = new Set<string>()
    const probes: Array<{ docId: string; sha256: string; probe: Probe }> = []
    const sharepointDocs: string[] = []

    for (const docId of documentIds) {
      const cached = this.cache.get(`${user.id}:${docId}`)
      if (cached && cached.until > Date.now()) {
        if (cached.allowed) allowed.add(docId)
        continue
      }
      const doc = this.deps.store.getDocument(docId)
      if (!doc) continue
      const base = this.deps.store.getBase(doc.baseId)
      if (!base) continue
      if (base.config.shared === true) {
        allowed.add(docId)
        continue
      }
      if (base.kind === 'folder' && base.source?.kind === 'folder') {
        const smb = base.source.smb
        if (!smb) {
          // A folder without SMB coordinates has no per-user ACL source; treat
          // it as readable by anyone who can reach the reader.
          allowed.add(docId)
          continue
        }
        const parts = [...splitPath(smb.prefix), ...splitPath(doc.relPath)]
        probes.push({ docId, sha256: doc.sha256, probe: { server: smb.server, share: smb.share, parts, directory: false, digest: doc.sha256 } })
      } else if (base.kind === 'sharepoint') {
        sharepointDocs.push(docId)
      } else {
        // Internal bases are reader-only; anyone authenticated may search them.
        allowed.add(docId)
      }
    }

    if (probes.length) {
      const ad = this.deps.ad()
      if (!ad) throw new Error('Active Directory backend is not configured')
      let ticket: string
      try {
        ticket = ticketFor(user)
      } catch {
        // A session without a Kerberos ticket (e.g. after a restart) hides
        // everything until the user signs in again.
        return new Set()
      }
      let results: boolean[]
      try {
        results = await ad.checkAccess(ticket, probes.map(entry => entry.probe))
      } catch {
        // A failed ACL check hides everything rather than leaking it.
        results = probes.map(() => false)
      }
      results.forEach((granted, index) => {
        const entry = probes[index]!
        this.remember(user.id, entry.docId, granted)
        if (granted) allowed.add(entry.docId)
      })
    }

    if (sharepointDocs.length) {
      const groups = new Set(user.groups.map(group => group.toLowerCase()))
      if (this.deps.entraGroups) {
        try {
          for (const group of await this.deps.entraGroups(user)) groups.add(group.toLowerCase())
        } catch {
          // Group expansion failure leaves the session groups only.
        }
      }
      for (const docId of sharepointDocs) {
        const entries = this.deps.store.aclForDocument(docId)
        const granted = entries.some(entry => {
          if (!['read', 'write', 'full'].includes(entry.permission)) return false
          return entry.kind === 'user'
            ? entry.principal.toLowerCase() === user.id.toLowerCase()
            : groups.has(entry.principal.toLowerCase())
        })
        this.remember(user.id, docId, granted)
        if (granted) allowed.add(docId)
      }
    }

    return allowed
  }

  private remember(userId: string, docId: string, allowed: boolean): void {
    this.cache.set(`${userId}:${docId}`, { allowed, until: Date.now() + CACHE_MS })
    if (this.cache.size > 20_000) {
      const cutoff = Date.now() + CACHE_MS
      for (const [key, value] of this.cache) if (value.until < cutoff) this.cache.delete(key)
    }
  }
}

/** AD tickets are held by the session registry; this is injected per request. */
const tickets = new Map<string, string>()

export function setTicket(userId: string, token: string): void {
  tickets.set(userId, token)
}

export function ticketFor(user: SessionUser): string {
  const ticket = tickets.get(user.id)
  if (!ticket) throw new Error('Your domain session has no ticket; sign in again')
  return ticket
}

export function clearTicket(userId: string): void {
  tickets.delete(userId)
}

function splitPath(value: string): string[] {
  return (value ?? '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
}
