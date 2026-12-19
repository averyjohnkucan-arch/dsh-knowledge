import type { AuthorizationServer } from 'oauth4webapi'
import { DEFAULT_GRAPH_BASE_URL } from './sharepoint.js'
import type { KnowledgeConfig } from './types.js'

export type OneDriveSettings = Pick<KnowledgeConfig, 'sharepointBaseUrl' | 'sharepointTokenUrl'>

// https://learn.microsoft.com/en-us/graph/deployments
const clouds = new Map([
  ['https://graph.microsoft.com', { login: 'https://login.microsoftonline.com', downloads: ['1drv.com', 'onedrive.live.com', 'sharepoint.com'] }],
  ['https://graph.microsoft.us', { login: 'https://login.microsoftonline.us', downloads: ['sharepoint.us'] }],
  ['https://dod-graph.microsoft.us', { login: 'https://login.microsoftonline.us', downloads: ['sharepoint-mil.us'] }],
  ['https://microsoftgraph.chinacloudapi.cn', { login: 'https://login.chinacloudapi.cn', downloads: ['sharepoint.cn'] }],
])

function endpoint(value: string) {
  const url = URL.parse(value.replace(/\/+$/, ''))
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(value)) return
  return url
}

/** Pin both sides of the PKCE exchange and the delegated scope to the same
 * configuration snapshot. A malformed override must never fall back silently. */
export function oneDriveEndpoints(settings?: OneDriveSettings) {
  const base = endpoint(settings?.sharepointBaseUrl.trim() || DEFAULT_GRAPH_BASE_URL)
  if (!base) return
  const cloud = clouds.get(base.origin)
  const login = cloud?.login ?? 'https://login.microsoftonline.com'
  const token = endpoint(settings?.sharepointTokenUrl.trim() || login + '/common/oauth2/v2.0/token')
  if (!token || !token.pathname.endsWith('/token')) return
  if (cloud && [...clouds.values()].some(other => other.login === token.origin && other.login !== login)) return
  const server: AuthorizationServer = {
    issuer: token.href.replace(/\/oauth2\/v2\.0\/token$/, '/v2.0').replace(/\/token$/, ''),
    authorization_endpoint: new URL('authorize', token).href,
    token_endpoint: token.href,
  }
  return {
    server,
    graph: base.href.replace(/\/+$/, ''),
    origin: base.origin,
    scope: base.origin + '/Files.Read',
    acceptsDownload(url: URL) {
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false
      if (!cloud) return url.origin === base.origin
      return !url.port && cloud.downloads.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))
    },
  }
}

export type OneDriveEndpoints = NonNullable<ReturnType<typeof oneDriveEndpoints>>
