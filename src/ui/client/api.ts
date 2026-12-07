/**
 * Same-origin JSON client for the knowledge HTTP surface.
 * @module dsh-knowledge/ui/client/api
 */

export interface ApiAuthStatus {
  mode: 'none' | 'local' | 'ad'
  signedIn: boolean
  user?: { id: string; name: string; kind: 'local' | 'ad'; groups: string[]; permissions: string[] }
  canConfigure: boolean
}

export interface ApiBase {
  id: string
  name: string
  kind: 'internal' | 'folder' | 'sharepoint'
  shared?: boolean
  source?: { kind: string; root?: string; smb?: { server: string; share: string; prefix: string }; siteId?: string; driveId?: string }
  documentCount: number
  chunkCount: number
}

export interface ApiDocument {
  id: string
  baseId: string
  title: string
  relPath: string
  mime: string
  status: string
  error?: string
  pages: number
  chunkCount: number
  size: number
  updatedAt: number
}

export interface ApiHit {
  chunkId: string
  documentId: string
  baseId: string
  title: string
  heading: string
  text: string
  pageStart: number | null
  pageEnd: number | null
  score: number
  lexicalScore: number | null
  vectorScore: number | null
  citation: string
}

export interface ApiSearch {
  hits: ApiHit[]
  mode: string
  tookMs: number
  acl?: { checked: number; hidden: number; ms: number }
  reranked?: boolean
}

export interface ApiDocumentView {
  document: { id: string; title: string; relPath: string; revision: string; pages: number; status: string }
  markdown: string
  revision: string
  chunks: Array<{ id: string; index: number; heading: string; pageStart: number | null; pageEnd: number | null; charStart: number; charEnd: number }>
}

export class KnowledgeApi {
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      ...init,
    })
    const body = await response.json().catch(() => ({ ok: false, error: { message: `HTTP ${response.status}` } })) as {
      ok?: boolean
      value?: T
      error?: { message?: string }
    }
    if (!response.ok || body.ok !== true) throw new Error(body.error?.message ?? `Request failed (${response.status})`)
    return body.value as T
  }

  status(): Promise<{ auth: ApiAuthStatus; stats: { bases: number; documents: number; chunks: number } }> {
    return this.request('/knowledge/status')
  }

  login(body: { username?: string; password: string }): Promise<ApiAuthStatus> {
    return this.request('/knowledge/auth/login', { method: 'POST', body: JSON.stringify(body) })
  }

  logout(): Promise<unknown> {
    return this.request('/knowledge/auth/logout', { method: 'POST', body: '{}' })
  }

  bases(): Promise<ApiBase[]> {
    return this.request('/knowledge/bases')
  }

  createBase(body: unknown): Promise<ApiBase> {
    return this.request('/knowledge/bases', { method: 'POST', body: JSON.stringify(body) })
  }

  updateBase(id: string, body: { name?: string; shared?: boolean }): Promise<ApiBase> {
    return this.request(`/knowledge/bases/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) })
  }

  deleteBase(id: string): Promise<unknown> {
    return this.request(`/knowledge/bases/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}' })
  }

  documents(baseId: string): Promise<ApiDocument[]> {
    return this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/documents`)
  }

  importDocument(baseId: string, body: unknown): Promise<unknown> {
    return this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/import`, { method: 'POST', body: JSON.stringify(body) })
  }

  sync(baseId: string): Promise<unknown> {
    return this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/sync`, { method: 'POST', body: '{}' })
  }

  search(query: string, baseId?: string, topK = 6): Promise<ApiSearch> {
    const body = JSON.stringify({ query, topK })
    return baseId
      ? this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/search`, { method: 'POST', body })
      : this.request('/knowledge/search', { method: 'POST', body })
  }

  document(documentId: string): Promise<ApiDocumentView> {
    return this.request(`/knowledge/documents/${encodeURIComponent(documentId)}`)
  }

  settings(): Promise<Record<string, unknown>> {
    return this.request('/knowledge/settings')
  }

  saveSettings(body: unknown): Promise<Record<string, unknown>> {
    return this.request('/knowledge/settings', { method: 'PATCH', body: JSON.stringify(body) })
  }

  resolveSharePoint(siteUrl: string): Promise<{ siteId: string; driveId: string }> {
    return this.request('/knowledge/sharepoint/resolve', { method: 'POST', body: JSON.stringify({ siteUrl }) })
  }

  stats(): Promise<Record<string, number>> {
    return this.request('/knowledge/stats')
  }

  rawUrl(documentId: string): string {
    return `/knowledge/documents/${encodeURIComponent(documentId)}/raw`
  }
}
