/**
 * Plugin configuration: deployment defaults, per-base overrides, and a
 * read-only migration of the v1 plugin's saved global overrides. The v1
 * database is never opened or modified.
 * @module dsh-knowledge/knowledge/config
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AuthMode } from '../shared/types.js'

export interface SharePointConfig {
  tenantId: string
  clientId: string
  clientSecret: string
  /** Graph root, e.g. https://graph.microsoft.us/v1.0 (empty = public cloud). */
  baseUrl: string
  /** Token endpoint override for sovereign clouds or a test proxy. */
  tokenUrl: string
}

export interface Config {
  embeddingProvider: 'none' | 'openai' | 'ollama'
  embeddingBaseUrl: string
  embeddingModel: string
  embeddingApiKey: string
  embeddingBatchSize: number
  rerankModel: string
  rerankBaseUrl: string
  rerankApiKey: string
  chunkSize: number
  chunkOverlap: number
  topK: number
  searchMode: 'auto' | 'hybrid' | 'vector' | 'lexical'
  aclMode: 'prefilter' | 'postfilter'
  similarityThreshold: number
  rrfVectorWeight: number
  keepInternalMarkdown: boolean
  ocrEnabled: boolean
  ocrProvider: 'none' | 'tesseract' | 'external' | 'ovis'
  ocrEndpoint: string
  ocrApiKey: string
  ocrLanguage: string
  ocrMinTextChars: number
  ovisPython: string
  ovisPackageDir: string
  ovisModelDir: string
  ovisTimeoutSeconds: number
  ovisDpi: number
  ovisStartupTimeoutSeconds: number
  ovisMinFreeMiB: number
  ocrFallback: 'tesseract' | 'external' | 'none'
  ocrFallbackCooldownSeconds: number
  authMode: AuthMode
  allowLocalAdmin: boolean
  adConfigPath: string
  adBackend: 'samba' | 'mock'
  adMockFile: string
  adGroupPolicyFile: string
  sharepoint: SharePointConfig
  folderSyncSeconds: number
  localModelCacheDir: string
  /** Test-only: override the storage root. */
  storageDir: string
}

export type ConfigOverrides = Partial<Omit<Config, 'sharepoint' | 'storageDir'>> & {
  sharepoint?: Partial<SharePointConfig>
}

export const DEFAULT_CONFIG: Config = {
  embeddingProvider: 'none',
  embeddingBaseUrl: '',
  embeddingModel: '',
  embeddingApiKey: '',
  embeddingBatchSize: 32,
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 4,
  searchMode: 'auto',
  aclMode: 'postfilter',
  similarityThreshold: 0,
  rrfVectorWeight: 1,
  keepInternalMarkdown: true,
  ocrEnabled: true,
  ocrProvider: 'tesseract',
  ocrEndpoint: '',
  ocrApiKey: '',
  ocrLanguage: 'eng',
  ocrMinTextChars: 16,
  ovisPython: '',
  ovisPackageDir: '',
  ovisModelDir: '',
  ovisTimeoutSeconds: 900,
  ovisDpi: 200,
  ovisStartupTimeoutSeconds: 180,
  ovisMinFreeMiB: 1024,
  ocrFallback: 'tesseract',
  ocrFallbackCooldownSeconds: 300,
  authMode: 'none',
  allowLocalAdmin: true,
  adConfigPath: '',
  adBackend: 'samba',
  adMockFile: '',
  adGroupPolicyFile: '',
  sharepoint: { tenantId: '', clientId: '', clientSecret: '', baseUrl: '', tokenUrl: '' },
  folderSyncSeconds: 60,
  localModelCacheDir: '',
  storageDir: '',
}

export function dshHome(): string {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function resolveConfig(base: Config, overrides?: ConfigOverrides | null): Config {
  if (!overrides) return base
  const { sharepoint: _ignored, ...rest } = overrides
  const merged: Config = { ...base, ...stripUndefined(rest) }
  const sp = overrides.sharepoint ?? {}
  merged.sharepoint = {
    tenantId: sp.tenantId ?? base.sharepoint.tenantId,
    clientId: sp.clientId ?? base.sharepoint.clientId,
    clientSecret: sp.clientSecret ?? base.sharepoint.clientSecret,
    baseUrl: sp.baseUrl ?? base.sharepoint.baseUrl,
    tokenUrl: sp.tokenUrl ?? base.sharepoint.tokenUrl,
  }
  return merged
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>
}

/**
 * Read the v1 plugin's global overrides (`<DSH_HOME>/storages/knowledge.json`)
 * and translate the settings that still mean something in v2. Returns an
 * empty object when the file is missing or unreadable.
 */
export async function migrateLegacyConfig(home: string = dshHome()): Promise<ConfigOverrides> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(join(home, 'storages', 'knowledge.json'), 'utf8'))
  } catch {
    return {}
  }
  const global = rec(raw)?.['global']
  const overrides = rec(global)?.['overrides']
  if (!rec(overrides)) return {}
  const o = rec(overrides) as Record<string, unknown>
  const out: ConfigOverrides = {}
  if (typeof o.ocrEnabled === 'boolean') out.ocrEnabled = o.ocrEnabled
  if (typeof o.keepInternalMarkdown === 'boolean') out.keepInternalMarkdown = o.keepInternalMarkdown
  if (typeof o.embeddingProvider === 'string' && ['none', 'openai', 'ollama'].includes(o.embeddingProvider)) {
    out.embeddingProvider = o.embeddingProvider as Config['embeddingProvider']
  }
  if (typeof o.embeddingBaseUrl === 'string') out.embeddingBaseUrl = o.embeddingBaseUrl
  if (typeof o.embeddingModel === 'string') out.embeddingModel = o.embeddingModel
  if (typeof o.ocrLanguage === 'string') out.ocrLanguage = o.ocrLanguage
  if (typeof o.chunkSize === 'number') out.chunkSize = o.chunkSize
  if (typeof o.chunkOverlap === 'number') out.chunkOverlap = o.chunkOverlap
  if (typeof o.topK === 'number') out.topK = o.topK
  // v1's local OCR provider names (ovis-local, paddle, mineru) all become the
  // same v2 pipeline: text layer first, OCR where it is missing.
  if (typeof o.documentProcessorProvider === 'string') out.ocrEnabled = o.ocrEnabled !== false
  return out
}

function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
