/**
 * Document ingestion: read → parse (OCR where needed) → Markdown → chunks →
 * embeddings → index. One code path serves uploads, folder sync and
 * SharePoint downloads, so every document gets the same provenance and status
 * semantics.
 * @module dsh-knowledge/knowledge/ingest
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { IngestReport } from '../shared/types.js'
import type { Config } from './config.js'
import { chunkMarkdown } from './chunk.js'
import type { ChunkDraft } from './chunk.js'
import { createEmbedder } from './embed.js'
import type { OcrEngine } from './ocr.js'
import { mimeFor, parseFile } from './parse.js'
import type { Store } from './store.js'

export interface IngestDeps {
  store: Store
  configForBase: (baseId: string) => Config
  ocr: OcrEngine
  fetchImpl?: typeof fetch
}

export class Ingestor {
  constructor(private readonly deps: IngestDeps) {}

  /** Ingest from a file on disk (folder sources, path imports). */
  async ingestPath(baseId: string, absolutePath: string, relPath: string): Promise<IngestReport> {
    const started = Date.now()
    const buffer = new Uint8Array(await readFile(absolutePath))
    return this.ingestBuffer(baseId, basename(absolutePath), buffer, {
      relPath,
      sourcePath: absolutePath,
      started,
    })
  }

  /** Ingest an uploaded or downloaded buffer. */
  async ingestUpload(baseId: string, name: string, buffer: Uint8Array): Promise<IngestReport> {
    return this.ingestBuffer(baseId, name, buffer, { relPath: name, started: Date.now(), keepRaw: true })
  }

  private async ingestBuffer(
    baseId: string,
    name: string,
    buffer: Uint8Array,
    options: { relPath: string; sourcePath?: string; keepRaw?: boolean; started: number },
  ): Promise<IngestReport> {
    const { store, configForBase, ocr } = this.deps
    const config = configForBase(baseId)
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const title = name.replace(/\.[^.]+$/, '')
    const existing = store.findDocument(baseId, options.relPath)
    if (existing && existing.status === 'ready' && existing.sha256 === sha256) {
      return { documentId: existing.id, title: existing.title, status: 'unchanged', chunks: existing.chunkCount, pages: existing.pages, ms: Date.now() - options.started }
    }

    const document = store.upsertDocument({
      baseId,
      relPath: options.relPath,
      title,
      mime: mimeFor(name),
      sha256,
      size: buffer.byteLength,
      mtime: Date.now(),
    })
    store.setDocumentStatus(document.id, 'parsing')

    try {
      if (options.keepRaw) await this.saveRaw(document.id, name, buffer)
      const parsed = await parseFile(name, buffer, {
        ocr,
        ocrEnabled: config.ocrEnabled && config.ocrProvider !== 'none',
        ocrLanguage: config.ocrLanguage,
        ocrMinTextChars: config.ocrMinTextChars,
      })
      if (!parsed.markdown.trim()) throw new Error('The document produced no text (empty file or unreadable pages)')
      store.setDocumentStatus(document.id, 'indexing')

      const drafts = chunkMarkdown(parsed.markdown, { chunkSize: config.chunkSize, chunkOverlap: config.chunkOverlap })
      if (!drafts.length) throw new Error('The document produced no indexable passages')
      const revision = createHash('sha256').update(parsed.markdown).digest('hex').slice(0, 16)
      const chunks = drafts.map(draft => toChunkRecord(document.id, baseId, draft))
      store.commitDocument({ documentId: document.id, markdown: parsed.markdown, revision, pages: parsed.pages, sha256, chunks })

      let warning: string | undefined
      const embedder = createEmbedder(config)
      if (embedder && chunks.length) {
        try {
          const batchSize = Math.max(1, config.embeddingBatchSize)
          for (let offset = 0; offset < chunks.length; offset += batchSize) {
            const batch = chunks.slice(offset, offset + batchSize)
            const texts = batch.map(chunk => `${title}\n${chunk.heading}\n\n${chunk.text}`)
            const vectors = await embedder.embed(texts)
            store.putVectors(batch.map((chunk, index) => ({ chunkId: chunk.id, dim: vectors[index]?.length ?? 0, vector: vectors[index]! })))
          }
        } catch (error) {
          warning = `Embedding failed: ${error instanceof Error ? error.message : String(error)}; lexical search still works.`
        }
      }
      if (parsed.warnings.length) {
        warning = [warning, ...parsed.warnings].filter(Boolean).join(' ')
      }
      return {
        documentId: document.id,
        title,
        status: 'ready',
        chunks: chunks.length,
        pages: parsed.pages,
        error: warning,
        ms: Date.now() - options.started,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      store.setDocumentStatus(document.id, 'failed', message)
      return { documentId: document.id, title, status: 'failed', chunks: 0, pages: 0, error: message, ms: Date.now() - options.started }
    }
  }

  private async saveRaw(documentId: string, name: string, buffer: Uint8Array): Promise<void> {
    const dir = join(this.deps.store.rawDir, documentId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, safeName(name)), buffer)
  }

  /** Absolute path of a retained original upload, when one exists. */
  async rawPath(documentId: string): Promise<string | undefined> {
    const directory = join(this.deps.store.rawDir, documentId)
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      const file = entries.find(entry => entry.isFile())
      return file ? join(directory, file.name) : undefined
    } catch {
      return undefined
    }
  }
}

function safeName(name: string): string {
  return basename(name).replace(/[^\w.\- ]+/g, '_').slice(0, 160) || 'document'
}

function toChunkRecord(documentId: string, baseId: string, draft: ChunkDraft) {
  return {
    id: `c_${randomBytes(9).toString('base64url')}`,
    documentId,
    baseId,
    index: draft.index,
    text: draft.text,
    heading: draft.heading,
    pageStart: draft.pageStart,
    pageEnd: draft.pageEnd,
    charStart: draft.charStart,
    charEnd: draft.charEnd,
    tokens: draft.tokens,
    sha256: createHash('sha256').update(draft.text).digest('hex'),
  }
}
