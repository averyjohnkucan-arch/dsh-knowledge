/**
 * Embedding providers. Vectors are unit-normalized so the vector lane is a
 * plain dot product. Providers are stateless HTTP; failures are retried with
 * backoff and then surface to the caller (which keeps lexical search working).
 * @module dsh-knowledge/knowledge/embed
 */

import type { Config } from './config.js'

export interface Embedder {
  model: string
  embed(texts: string[]): Promise<Float32Array[]>
}

export function createEmbedder(config: Config): Embedder | undefined {
  if (config.embeddingProvider === 'none' || !config.embeddingModel) return undefined
  if (config.embeddingProvider === 'ollama') {
    return new OllamaEmbedder(config.embeddingBaseUrl || 'http://127.0.0.1:11434', config.embeddingModel)
  }
  return new OpenAIEmbedder(
    config.embeddingBaseUrl || 'https://api.openai.com/v1',
    config.embeddingModel,
    config.embeddingApiKey,
  )
}

class OpenAIEmbedder implements Embedder {
  constructor(
    private readonly baseUrl: string,
    readonly model: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async embed(texts: string[]): Promise<Float32Array[]> {
    const body = await withRetry(async () => {
      const response = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.model, input: texts }),
      })
      if (!response.ok) throw new HttpEmbeddingError(response.status, await response.text().catch(() => ''))
      return (await response.json()) as { data?: Array<{ index: number; embedding: number[] }> }
    }, 'OpenAI-compatible embeddings')
    const rows = body.data ?? []
    if (rows.length !== texts.length) throw new Error(`Embedding endpoint returned ${rows.length} vectors for ${texts.length} inputs`)
    return rows.sort((a, b) => a.index - b.index).map(row => normalize(Float32Array.from(row.embedding)))
  }
}

class OllamaEmbedder implements Embedder {
  constructor(
    private readonly baseUrl: string,
    readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async embed(texts: string[]): Promise<Float32Array[]> {
    const body = await withRetry(async () => {
      const response = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: texts }),
      })
      if (!response.ok) throw new HttpEmbeddingError(response.status, await response.text().catch(() => ''))
      return (await response.json()) as { embeddings?: number[][] }
    }, 'Ollama embeddings')
    const rows = body.embeddings ?? []
    if (rows.length !== texts.length) throw new Error(`Ollama returned ${rows.length} vectors for ${texts.length} inputs`)
    return rows.map(row => normalize(Float32Array.from(row)))
  }
}

class HttpEmbeddingError extends Error {
  constructor(readonly status: number, body: string) {
    super(`Embedding request failed (${status})${body ? `: ${body.slice(0, 300)}` : ''}`)
  }
}

async function withRetry<T>(run: () => Promise<T>, label: string): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await run()
    } catch (error) {
      lastError = error
      const status = error instanceof HttpEmbeddingError ? error.status : 0
      const retryable = status === 0 || status === 429 || status >= 500
      if (!retryable || attempt === 2) break
      await new Promise(resolve => setTimeout(resolve, 300 * 2 ** attempt))
    }
  }
  throw new Error(`${label} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

export function normalize(vector: Float32Array): Float32Array {
  let norm = 0
  for (let i = 0; i < vector.length; i++) norm += vector[i]! * vector[i]!
  norm = Math.sqrt(norm)
  if (norm === 0) return vector
  const out = new Float32Array(vector.length)
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! / norm
  return out
}

export function dot(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < length; i++) sum += a[i]! * b[i]!
  return sum
}
