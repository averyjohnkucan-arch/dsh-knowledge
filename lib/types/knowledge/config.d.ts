/**
 * Plugin configuration: deployment defaults, per-base overrides, and a
 * read-only migration of the v1 plugin's saved global overrides. The v1
 * database is never opened or modified.
 * @module dsh-knowledge/knowledge/config
 */
import type { AuthMode } from '../shared/types.js';
export interface SharePointConfig {
    tenantId: string;
    clientId: string;
    clientSecret: string;
    /** Graph root, e.g. https://graph.microsoft.us/v1.0 (empty = public cloud). */
    baseUrl: string;
    /** Token endpoint override for sovereign clouds or a test proxy. */
    tokenUrl: string;
}
export interface Config {
    embeddingProvider: 'none' | 'openai' | 'ollama';
    embeddingBaseUrl: string;
    embeddingModel: string;
    embeddingApiKey: string;
    embeddingBatchSize: number;
    rerankModel: string;
    rerankBaseUrl: string;
    rerankApiKey: string;
    chunkSize: number;
    chunkOverlap: number;
    topK: number;
    searchMode: 'auto' | 'hybrid' | 'vector' | 'lexical';
    aclMode: 'prefilter' | 'postfilter';
    similarityThreshold: number;
    rrfVectorWeight: number;
    keepInternalMarkdown: boolean;
    ocrEnabled: boolean;
    ocrProvider: 'none' | 'tesseract' | 'external' | 'ovis';
    ocrEndpoint: string;
    ocrApiKey: string;
    ocrLanguage: string;
    ocrMinTextChars: number;
    ovisPython: string;
    ovisPackageDir: string;
    ovisModelDir: string;
    ovisTimeoutSeconds: number;
    ovisDpi: number;
    ovisStartupTimeoutSeconds: number;
    ovisMinFreeMiB: number;
    ocrFallback: 'tesseract' | 'external' | 'none';
    ocrFallbackCooldownSeconds: number;
    authMode: AuthMode;
    allowLocalAdmin: boolean;
    adConfigPath: string;
    adBackend: 'samba' | 'mock';
    adMockFile: string;
    adGroupPolicyFile: string;
    sharepoint: SharePointConfig;
    folderSyncSeconds: number;
    localModelCacheDir: string;
    /** Test-only: override the storage root. */
    storageDir: string;
}
export type ConfigOverrides = Partial<Omit<Config, 'sharepoint' | 'storageDir'>> & {
    sharepoint?: Partial<SharePointConfig>;
};
export declare const DEFAULT_CONFIG: Config;
export declare function dshHome(): string;
export declare function resolveConfig(base: Config, overrides?: ConfigOverrides | null): Config;
/**
 * Read the v1 plugin's global overrides (`<DSH_HOME>/storages/knowledge.json`)
 * and translate the settings that still mean something in v2. Returns an
 * empty object when the file is missing or unreadable.
 */
export declare function migrateLegacyConfig(home?: string): Promise<ConfigOverrides>;
