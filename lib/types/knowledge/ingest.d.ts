/**
 * Document ingestion: read → parse (OCR where needed) → Markdown → chunks →
 * embeddings → index. One code path serves uploads, folder sync and
 * SharePoint downloads, so every document gets the same provenance and status
 * semantics.
 * @module dsh-knowledge/knowledge/ingest
 */
import type { IngestReport } from '../shared/types.js';
import type { Config } from './config.js';
import type { OcrEngine } from './ocr.js';
import type { Store } from './store.js';
export interface IngestDeps {
    store: Store;
    configForBase: (baseId: string) => Config;
    ocr: OcrEngine;
    fetchImpl?: typeof fetch;
}
export declare class Ingestor {
    private readonly deps;
    constructor(deps: IngestDeps);
    /** Ingest from a file on disk (folder sources, path imports). */
    ingestPath(baseId: string, absolutePath: string, relPath: string): Promise<IngestReport>;
    /** Ingest an uploaded or downloaded buffer. */
    ingestUpload(baseId: string, name: string, buffer: Uint8Array): Promise<IngestReport>;
    private ingestBuffer;
    private saveRaw;
    /** Absolute path of a retained original upload, when one exists. */
    rawPath(documentId: string, name: string): Promise<string | undefined>;
}
