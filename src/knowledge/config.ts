/**
 * Plugin configuration (schemastery) and resolved-config merging. The
 * cordis.yml `config:` block supplies deployment defaults; the browser panel
 * can override them at runtime (persisted in the domain global slot), and
 * every base can layer its own per-base config on top.
 * @module dsh-knowledge/knowledge/config
 */

import Schema from '@deepseek-ai/schemastery'
import type { ConfigOverrides } from './domain.js'
import type { BaseConfig, EmbeddingProvider, KnowledgeConfig, SearchMode } from './types.js'
import type { DocumentProcessor, MineruTier } from './processing-types.js'

export interface Config {
  autoSetupLocalModels?: boolean
  ocrEnabled?: boolean
  deferredPhotoCaptions?: boolean
  deferredPhotoCaptionModel?: string
  deferredChartEnrichment?: boolean
  structureV3Charts?: boolean
  embeddingProvider: EmbeddingProvider
  embeddingBaseUrl: string
  embeddingModel: string
  embeddingDimensions?: number
  embeddingApiKey: string
  rerankModel: string
  rerankBaseUrl: string
  rerankApiKey: string
  /** Total local rerank budget, including queue wait (10–300 seconds). */
  localRerankTimeoutMs: number
  keepInternalMarkdown?: boolean
  smartChunk: boolean
  chunkSeparator: string
  chunkSize: number
  chunkOverlap: number
  topK: number
  searchMode: SearchMode
  similarityThreshold: number
  mmrDiversity: number
  /** Relative weight of the vector lane in RRF hybrid fusion (0.1–5, 1 = balanced). */
  rrfVectorWeight: number
  embeddingBatchSize: number
  /** Neighbouring chunks (±) attached to each search hit as context (0–3). */
  siblingChunks: number
  /** Local-model cache root; empty = `<DSH_HOME>/cache/dsh-knowledge/local-models`. */
  localModelCacheDir: string
  /** Hugging Face endpoint override (mirror); empty = official hub / `HF_ENDPOINT` env. */
  hfEndpoint: string
  /** Optional package index for the isolated managed MinerU environment. */
  mineruPythonIndexUrl?: string
  /** Chunk SQLite file; empty = `<DSH_HOME>/storages/knowledge-chunks.sqlite`. */
  chunkStorePath: string
  /** Built-in parsing, legacy MinerU cloud, or an independently deployed V1 service. */
  documentProcessorProvider: Exclude<DocumentProcessor, 'paddle'>
  /** MinerU API key (required when provider is `mineru`). */
  mineruApiKey: string
  /** MinerU API host; empty = https://mineru.net */
  mineruApiHost: string
  mineruLocalUrl?: string
  mineruLocalApiKey?: string
  mineruTier?: MineruTier
  documentProcessingTimeoutMs?: number
  structuredChunking?: boolean
  /** Semantic chunking: embed paragraph-level segments and merge similar adjacent ones. */
  semanticChunk: boolean
  /** Cosine threshold below which adjacent segments start a new chunk (0–1). */
  semanticChunkThreshold: number
  semanticChunkCandidateTokens?: number
  /** Token budget per chunk (0 = off); oversized chunks split at preferred boundaries. */
  chunkTokenLimit: number
  /** Same-name conflict strategy for file imports: keep / replace / rename (Cherry's default). */
  conflictStrategy: 'keep' | 'replace' | 'rename'
  /** Auto-refresh URL documents older than this many hours (0 = off). */
  urlRefreshHours: number
  /** Image/table captioning: `off` / `openai` (vision chat API) / `ollama` (local VLM). */
  imageCaptionProvider: 'off' | 'paddle' | 'dsh' | 'openai' | 'ollama'
  /** Captioning model id (OpenAI-compatible vision model, or an Ollama VLM like llava / qwen2.5vl). */
  imageCaptionModel: string
  /** Captioning API root; empty = the embedding base URL (openai) or http://127.0.0.1:11434 (ollama). */
  imageCaptionBaseUrl: string
  /** Captioning API key (openai provider). */
  imageCaptionApiKey: string
  /**
   * Re-run interrupted imports on startup (hash reuse re-embeds only the
   * batches that never landed). Off = mark them failed instead — Cherry's
   * posture: a deliberate app quit must not re-spend the embedding API.
   */
  resumeInterruptedOnStartup: boolean
  /**
   * Proactive auto-retrieval: on every user message, cheaply search the
   * enabled bases and inject clearly relevant chunks as model-visible
   * background, so imported facts reach the model even without an explicit
   * "use the knowledge base" instruction or a knowledge_search call.
   */
  autoRetrieve: boolean
  /** Include the short available-base list in the system prompt. */
  injectUsagePrompt?: boolean
  /**
   * Auto-retrieve seat cap per base (0–5, default 3; 0 excludes a base):
   * how many of THIS base's chunks may enter one injection.
   */
  autoRetrieveWeight: number
  /**
   * Local-model worker idle timeout in ms (default 60000). After this much
   * idle time the worker UNLOADS its loaded models (pipeline.dispose frees
   * the ~600MB ONNX sessions) but STAYS ALIVE — the binding is loaded exactly
   * once per process, so the Linux respawn failure ("Module did not
   * self-register") cannot happen; the next request reloads from disk (~1s).
   * 0 keeps the models hot forever (fastest, at the cost of resident memory).
   */
  localEmbeddingIgpuIdle?: boolean
  localEmbeddingMainGpuIdle?: boolean
  localOcrGpuWorkers?: number
  localEmbeddingThreads?: number
  localEmbeddingInstances?: number
  localEmbeddingMicroBatchSize?: number
  localWorkerIdleTimeoutMs: number
}

export const Config: Schema<Config> = Schema.object({
  autoSetupLocalModels: Schema.boolean().default(true),
  ocrEnabled: Schema.boolean().default(true),
  deferredPhotoCaptions: Schema.boolean().default(false),
  deferredPhotoCaptionModel: Schema.string().default(''),
  deferredChartEnrichment: Schema.boolean().default(false),
  structureV3Charts: Schema.boolean().default(true),
  embeddingProvider: Schema.union(['openai', 'ollama', 'local', 'none']).default('none'),
  embeddingBaseUrl: Schema.string().default(''),
  embeddingModel: Schema.string().default(''),
  embeddingDimensions: Schema.number().min(0).max(1024).step(1).default(0),
  embeddingApiKey: Schema.string().default(''),
  rerankModel: Schema.string().default(''),
  rerankBaseUrl: Schema.string().default(''),
  rerankApiKey: Schema.string().default(''),
  localRerankTimeoutMs: Schema.number().default(60000),
  keepInternalMarkdown: Schema.boolean().default(false),
  smartChunk: Schema.boolean().default(true),
  chunkSeparator: Schema.string().default('\n\n'),
  chunkSize: Schema.number().default(1024),
  chunkOverlap: Schema.number().default(200),
  topK: Schema.number().default(6),
  searchMode: Schema.union(['auto', 'hybrid', 'vector', 'lexical']).default('auto'),
  similarityThreshold: Schema.number().default(0),
  mmrDiversity: Schema.number().default(0),
  rrfVectorWeight: Schema.number().default(1),
  embeddingBatchSize: Schema.number().default(32),
  siblingChunks: Schema.number().default(1),
  localModelCacheDir: Schema.string().default(''),
  hfEndpoint: Schema.string().default(''),
  mineruPythonIndexUrl: Schema.string().default('https://pypi.org/simple'),
  chunkStorePath: Schema.string().default(''),
  documentProcessorProvider: Schema.union(['builtin', 'mineru', 'mineru-local', 'ovis-local']).default('builtin'),
  mineruApiKey: Schema.string().default(''),
  mineruApiHost: Schema.string().default(''),
  mineruLocalUrl: Schema.string().default('http://127.0.0.1:8000'),
  mineruLocalApiKey: Schema.string().default(''),
  mineruTier: Schema.union(['flash', 'basic', 'standard', 'advanced']).default('basic'),
  documentProcessingTimeoutMs: Schema.number().default(1_800_000),
  structuredChunking: Schema.boolean().default(true),
  semanticChunk: Schema.boolean().default(false),
  semanticChunkThreshold: Schema.number().default(0.75),
  semanticChunkCandidateTokens: Schema.number().default(128),
  chunkTokenLimit: Schema.number().default(0),
  conflictStrategy: Schema.union(['keep', 'replace', 'rename']).default('rename'),
  urlRefreshHours: Schema.number().default(0),
  imageCaptionProvider: Schema.union(['off', 'paddle', 'dsh', 'openai', 'ollama']).default('off'),
  imageCaptionModel: Schema.string().default(''),
  imageCaptionBaseUrl: Schema.string().default(''),
  imageCaptionApiKey: Schema.string().default(''),
  resumeInterruptedOnStartup: Schema.boolean().default(true),
  autoRetrieve: Schema.boolean().default(true),
  injectUsagePrompt: Schema.boolean().default(true),
  autoRetrieveWeight: Schema.number().default(3),
  localEmbeddingIgpuIdle: Schema.boolean().default(true),
  localEmbeddingMainGpuIdle: Schema.boolean().default(true),
  localOcrGpuWorkers: Schema.number().default(8),
  localEmbeddingThreads: Schema.number().default(0),
  localEmbeddingInstances: Schema.number().default(0),
  localEmbeddingMicroBatchSize: Schema.number().default(1),
  localWorkerIdleTimeoutMs: Schema.number().default(0),
})

/** Resolve a full config from deployment defaults plus runtime overrides. */
export function resolveConfig(config: Config, overrides: ConfigOverrides): KnowledgeConfig {
  const apiKey = overrides.embeddingApiKey
    ?? process.env.KNOWLEDGE_API_KEY
    ?? config.embeddingApiKey
  const rerankApiKey = overrides.rerankApiKey
    ?? process.env.KNOWLEDGE_RERANK_API_KEY
    ?? config.rerankApiKey
  const chunkSize = clampInt(overrides.chunkSize ?? config.chunkSize, 64, 100_000, 1024)
  const chunkOverlap = clampInt(overrides.chunkOverlap ?? config.chunkOverlap, 0, chunkSize - 1, 0)
  const topK = clampInt(overrides.topK ?? config.topK, 1, 50, 6)
  const embeddingBatchSize = clampInt(overrides.embeddingBatchSize ?? config.embeddingBatchSize, 1, 512, 32)
  const rrfVectorWeight = clampNumber(overrides.rrfVectorWeight ?? config.rrfVectorWeight, 0.1, 5, 1)
  const siblingChunks = clampInt(overrides.siblingChunks ?? config.siblingChunks, 0, 3, 1)
  return {
    embeddingProvider: overrides.embeddingProvider ?? config.embeddingProvider,
    embeddingBaseUrl: overrides.embeddingBaseUrl ?? config.embeddingBaseUrl,
    embeddingModel: overrides.embeddingModel ?? config.embeddingModel,
    embeddingDimensions: overrides.embeddingDimensions ?? config.embeddingDimensions ?? 0,
    embeddingApiKey: apiKey,
    rerankModel: overrides.rerankModel ?? config.rerankModel,
    rerankBaseUrl: overrides.rerankBaseUrl ?? config.rerankBaseUrl,
    rerankApiKey,
    localRerankTimeoutMs: clampInt(overrides.localRerankTimeoutMs ?? config.localRerankTimeoutMs, 10_000, 300_000, 60_000),
    keepInternalMarkdown: overrides.keepInternalMarkdown ?? config.keepInternalMarkdown ?? false,
    smartChunk: overrides.smartChunk ?? config.smartChunk,
    chunkSeparator: overrides.chunkSeparator ?? config.chunkSeparator,
    chunkSize,
    chunkOverlap,
    topK,
    searchMode: overrides.searchMode ?? config.searchMode,
    similarityThreshold: clampNumber(overrides.similarityThreshold ?? config.similarityThreshold, 0, 1, 0),
    mmrDiversity: clampNumber(overrides.mmrDiversity ?? config.mmrDiversity, 0, 1, 0),
    rrfVectorWeight,
    embeddingBatchSize,
    siblingChunks,
    hfEndpoint: overrides.hfEndpoint ?? config.hfEndpoint,
    mineruPythonIndexUrl: overrides.mineruPythonIndexUrl ?? config.mineruPythonIndexUrl ?? 'https://pypi.org/simple',
    documentProcessorProvider: overrides.documentProcessorProvider ?? config.documentProcessorProvider,
    mineruApiKey: overrides.mineruApiKey ?? config.mineruApiKey,
    mineruApiHost: overrides.mineruApiHost ?? config.mineruApiHost,
    mineruLocalUrl: overrides.mineruLocalUrl ?? config.mineruLocalUrl ?? 'http://127.0.0.1:8000',
    mineruLocalApiKey: overrides.mineruLocalApiKey ?? config.mineruLocalApiKey ?? '',
    mineruTier: overrides.mineruTier ?? config.mineruTier ?? 'basic',
    documentProcessingTimeoutMs: clampInt(overrides.documentProcessingTimeoutMs ?? config.documentProcessingTimeoutMs ?? 1_800_000, 10_000, 7_200_000, 1_800_000),
    structuredChunking: overrides.structuredChunking ?? config.structuredChunking ?? true,
    semanticChunk: overrides.semanticChunk ?? config.semanticChunk,
    semanticChunkThreshold: clampNumber(overrides.semanticChunkThreshold ?? config.semanticChunkThreshold, 0, 1, 0.75),
    semanticChunkCandidateTokens: clampInt(overrides.semanticChunkCandidateTokens ?? config.semanticChunkCandidateTokens ?? 128, 0, Math.min(1024, chunkSize), 128),
    chunkTokenLimit: clampInt(overrides.chunkTokenLimit ?? config.chunkTokenLimit, 0, 1_000_000, 0),
    conflictStrategy: overrides.conflictStrategy ?? config.conflictStrategy,
    urlRefreshHours: clampInt(overrides.urlRefreshHours ?? config.urlRefreshHours, 0, 24 * 365, 0),
    ocrEnabled: overrides.ocrEnabled ?? config.ocrEnabled ?? true,
    deferredPhotoCaptions: overrides.deferredPhotoCaptions ?? config.deferredPhotoCaptions ?? false,
    deferredPhotoCaptionModel: overrides.deferredPhotoCaptionModel ?? config.deferredPhotoCaptionModel ?? '',
    deferredChartEnrichment: overrides.deferredChartEnrichment ?? config.deferredChartEnrichment ?? false,
    structureV3Charts: overrides.structureV3Charts ?? config.structureV3Charts ?? true,
    imageCaptionProvider: overrides.imageCaptionProvider ?? config.imageCaptionProvider,
    imageCaptionModel: overrides.imageCaptionModel ?? config.imageCaptionModel,
    imageCaptionBaseUrl: overrides.imageCaptionBaseUrl ?? config.imageCaptionBaseUrl,
    imageCaptionApiKey: overrides.imageCaptionApiKey ?? config.imageCaptionApiKey,
    resumeInterruptedOnStartup: overrides.resumeInterruptedOnStartup ?? config.resumeInterruptedOnStartup,
    autoRetrieve: overrides.autoRetrieve ?? config.autoRetrieve,
    injectUsagePrompt: overrides.injectUsagePrompt ?? config.injectUsagePrompt ?? true,
    autoRetrieveWeight: clampInt(overrides.autoRetrieveWeight ?? config.autoRetrieveWeight, 0, 5, 3),
    localEmbeddingIgpuIdle: overrides.localEmbeddingIgpuIdle ?? config.localEmbeddingIgpuIdle ?? true,
    localEmbeddingMainGpuIdle: overrides.localEmbeddingMainGpuIdle ?? config.localEmbeddingMainGpuIdle ?? true,
    localOcrGpuWorkers: clampInt(overrides.localOcrGpuWorkers ?? config.localOcrGpuWorkers ?? 8, 1, 8, 8),
    localEmbeddingThreads: clampInt(overrides.localEmbeddingThreads ?? config.localEmbeddingThreads ?? 0, 0, 64, 0),
    localEmbeddingInstances: clampInt(overrides.localEmbeddingInstances ?? config.localEmbeddingInstances ?? 0, 0, 4, 0),
    localEmbeddingMicroBatchSize: clampInt(overrides.localEmbeddingMicroBatchSize ?? config.localEmbeddingMicroBatchSize ?? 1, 1, 8, 1),
    localWorkerIdleTimeoutMs: clampInt(overrides.localWorkerIdleTimeoutMs ?? config.localWorkerIdleTimeoutMs, 0, 24 * 3600 * 1000, 0),
    localModelCacheDir: overrides.localModelCacheDir ?? config.localModelCacheDir,
  }
}

/**
 * Resolve one base's effective config: plugin defaults, then global runtime
 * overrides, then that base's own per-base config (highest precedence for
 * the fields it sets).
 */
export function resolveConfigFor(config: Config, overrides: ConfigOverrides, baseConfig?: BaseConfig): KnowledgeConfig {
  const resolved = resolveConfig(config, overrides)
  if (baseConfig === undefined) return resolved
  const chunkSize = clampInt(baseConfig.chunkSize ?? resolved.chunkSize, 64, 100_000, 800)
  const chunkOverlap = clampInt(baseConfig.chunkOverlap ?? resolved.chunkOverlap, 0, chunkSize - 1, 0)
  const topK = clampInt(baseConfig.topK ?? resolved.topK, 1, 50, 6)
  return {
    ...resolved,
    embeddingProvider: baseConfig.embeddingProvider ?? resolved.embeddingProvider,
    embeddingBaseUrl: baseConfig.embeddingBaseUrl ?? resolved.embeddingBaseUrl,
    embeddingModel: baseConfig.embeddingModel ?? resolved.embeddingModel,
    embeddingDimensions: baseConfig.embeddingDimensions ?? resolved.embeddingDimensions ?? 0,
    embeddingApiKey: baseConfig.embeddingApiKey ?? resolved.embeddingApiKey,
    rerankModel: baseConfig.rerankModel ?? resolved.rerankModel,
    rerankBaseUrl: baseConfig.rerankBaseUrl ?? resolved.rerankBaseUrl,
    rerankApiKey: baseConfig.rerankApiKey ?? resolved.rerankApiKey,
    localRerankTimeoutMs: clampInt(baseConfig.localRerankTimeoutMs ?? resolved.localRerankTimeoutMs, 10_000, 300_000, 60_000),
    keepInternalMarkdown: baseConfig.keepInternalMarkdown ?? resolved.keepInternalMarkdown ?? false,
    smartChunk: baseConfig.smartChunk ?? resolved.smartChunk,
    chunkSeparator: baseConfig.chunkSeparator ?? resolved.chunkSeparator,
    chunkSize,
    chunkOverlap,
    topK,
    searchMode: baseConfig.searchMode ?? resolved.searchMode,
    similarityThreshold: clampNumber(baseConfig.similarityThreshold ?? resolved.similarityThreshold, 0, 1, 0),
    mmrDiversity: clampNumber(baseConfig.mmrDiversity ?? resolved.mmrDiversity, 0, 1, 0),
    rrfVectorWeight: clampNumber(baseConfig.rrfVectorWeight ?? resolved.rrfVectorWeight, 0.1, 5, 1),
    embeddingBatchSize: clampInt(baseConfig.embeddingBatchSize ?? resolved.embeddingBatchSize, 1, 512, 32),
    siblingChunks: clampInt(baseConfig.siblingChunks ?? resolved.siblingChunks, 0, 3, 1),
    documentProcessorProvider: baseConfig.documentProcessorProvider ?? resolved.documentProcessorProvider,
    mineruApiKey: baseConfig.mineruApiKey ?? resolved.mineruApiKey,
    mineruApiHost: baseConfig.mineruApiHost ?? resolved.mineruApiHost,
    mineruLocalUrl: baseConfig.mineruLocalUrl ?? resolved.mineruLocalUrl,
    mineruLocalApiKey: baseConfig.mineruLocalApiKey ?? resolved.mineruLocalApiKey,
    mineruTier: baseConfig.mineruTier ?? resolved.mineruTier,
    documentProcessingTimeoutMs: clampInt(baseConfig.documentProcessingTimeoutMs ?? resolved.documentProcessingTimeoutMs ?? 1_800_000, 10_000, 7_200_000, 1_800_000),
    structuredChunking: baseConfig.structuredChunking ?? resolved.structuredChunking,
    semanticChunk: baseConfig.semanticChunk ?? resolved.semanticChunk,
    semanticChunkThreshold: clampNumber(baseConfig.semanticChunkThreshold ?? resolved.semanticChunkThreshold, 0, 1, 0.75),
    semanticChunkCandidateTokens: clampInt(baseConfig.semanticChunkCandidateTokens ?? resolved.semanticChunkCandidateTokens ?? 128, 0, Math.min(1024, chunkSize), 128),
    chunkTokenLimit: clampInt(baseConfig.chunkTokenLimit ?? resolved.chunkTokenLimit, 0, 1_000_000, 0),
    conflictStrategy: baseConfig.conflictStrategy ?? resolved.conflictStrategy,
    urlRefreshHours: clampInt(baseConfig.urlRefreshHours ?? resolved.urlRefreshHours, 0, 24 * 365, 0),
    ocrEnabled: baseConfig.ocrEnabled ?? resolved.ocrEnabled ?? true,
    deferredPhotoCaptions: baseConfig.deferredPhotoCaptions ?? resolved.deferredPhotoCaptions ?? false,
    deferredPhotoCaptionModel: baseConfig.deferredPhotoCaptionModel ?? resolved.deferredPhotoCaptionModel ?? '',
    deferredChartEnrichment: baseConfig.deferredChartEnrichment ?? resolved.deferredChartEnrichment ?? false,
    structureV3Charts: baseConfig.structureV3Charts ?? resolved.structureV3Charts ?? true,
    imageCaptionProvider: baseConfig.imageCaptionProvider ?? resolved.imageCaptionProvider,
    imageCaptionModel: baseConfig.imageCaptionModel ?? resolved.imageCaptionModel,
    imageCaptionBaseUrl: baseConfig.imageCaptionBaseUrl ?? resolved.imageCaptionBaseUrl,
    imageCaptionApiKey: baseConfig.imageCaptionApiKey ?? resolved.imageCaptionApiKey,
    resumeInterruptedOnStartup: baseConfig.resumeInterruptedOnStartup ?? resolved.resumeInterruptedOnStartup,
    autoRetrieve: baseConfig.autoRetrieve ?? resolved.autoRetrieve,
    injectUsagePrompt: baseConfig.injectUsagePrompt ?? resolved.injectUsagePrompt,
    autoRetrieveWeight: clampInt(baseConfig.autoRetrieveWeight ?? resolved.autoRetrieveWeight, 0, 5, 3),
  }
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}
