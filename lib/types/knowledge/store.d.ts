/**
 * SQLite persistence for the knowledge service. One file holds base
 * metadata, documents (with their retained Markdown), chunks, the FTS5
 * lexical index, embeddings, SharePoint ACL snapshots, sessions and audit
 * entries. No other store exists.
 * @module dsh-knowledge/knowledge/store
 */
import { DatabaseSync } from 'node:sqlite';
import type { BaseKind, BaseSource, BaseSummary, ChunkRecord, DocumentStatus, DocumentSummary, ServerStats } from '../shared/types.js';
export interface BaseRow {
    id: string;
    name: string;
    kind: BaseKind;
    config: Record<string, unknown>;
    source: BaseSource | null;
    createdAt: number;
    updatedAt: number;
}
export interface DocumentRow {
    id: string;
    baseId: string;
    relPath: string;
    title: string;
    mime: string;
    status: DocumentStatus;
    error: string | null;
    sha256: string;
    revision: string;
    pages: number;
    chunkCount: number;
    size: number;
    mtime: number;
    createdAt: number;
    updatedAt: number;
}
export interface StoredChunk extends ChunkRecord {
    title: string;
    revision: string;
}
export declare class Store {
    readonly db: DatabaseSync;
    readonly rawDir: string;
    constructor(file: string, rawDir: string);
    private init;
    close(): void;
    listBases(): BaseSummary[];
    getBase(id: string): BaseRow | undefined;
    createBase(name: string, kind: BaseKind, source: BaseSource | null, config?: Record<string, unknown>): BaseRow;
    updateBase(id: string, patch: {
        name?: string;
        source?: BaseSource | null;
        config?: Record<string, unknown>;
    }): BaseRow | undefined;
    deleteBase(id: string): boolean;
    listDocuments(baseId: string): DocumentSummary[];
    getDocument(id: string): DocumentRow | undefined;
    findDocument(baseId: string, relPath: string): DocumentRow | undefined;
    upsertDocument(input: {
        baseId: string;
        relPath: string;
        title: string;
        mime: string;
        sha256?: string;
        size?: number;
        mtime?: number;
    }): DocumentRow;
    setDocumentStatus(id: string, status: DocumentStatus, error?: string | null): void;
    /**
     * Store the parsed Markdown revision and replace its chunks atomically.
     * Chunks and vectors from the previous revision are removed first.
     */
    commitDocument(input: {
        documentId: string;
        markdown: string;
        revision: string;
        pages: number;
        sha256: string;
        chunks: ChunkRecord[];
    }): void;
    getMarkdown(documentId: string): {
        markdown: string;
        sha256: string;
        revision: string;
    } | undefined;
    deleteDocument(id: string): void;
    chunksForDocument(documentId: string): ChunkRecord[];
    getChunk(chunkId: string): StoredChunk | undefined;
    /** Lexical (BM25) candidates, restricted to the given bases. */
    lexicalSearch(baseIds: string[], query: string, limit: number): Array<{
        chunkId: string;
        score: number;
    }>;
    /** All embeddings for the given bases (for the in-memory vector lane). */
    vectorEntries(baseIds: string[]): Array<{
        chunkId: string;
        dim: number;
        vector: Float32Array;
    }>;
    putVectors(entries: Array<{
        chunkId: string;
        dim: number;
        vector: Float32Array;
    }>): void;
    hasVectors(baseId: string): boolean;
    replaceAcl(documentId: string, entries: Array<{
        kind: 'user' | 'group';
        principal: string;
        permission: string;
    }>): void;
    aclForDocument(documentId: string): Array<{
        kind: 'user' | 'group';
        principal: string;
        permission: string;
    }>;
    documentsWithAcl(baseId: string): string[];
    getMeta(key: string): string | undefined;
    setMeta(key: string, value: string): void;
    createSession(user: {
        id: string;
        name: string;
        kind: 'local' | 'ad';
        groups: string[];
        permissions: string[];
    }, ttlMs: number): string;
    getSession(token: string): {
        userId: string;
        name: string;
        kind: 'local' | 'ad';
        groups: string[];
        permissions: string[];
        expiresAt: number;
    } | undefined;
    deleteSession(token: string): void;
    clearSessions(): void;
    purgeExpiredSessions(): void;
    audit(actor: string | null, action: string, detail?: unknown): void;
    stats(): ServerStats;
    private dbPath;
    private baseRow;
    private baseFromRow;
    private documentRow;
    private documentSummary;
    private chunkRow;
}
export declare function sha256Hex(value: string): string;
