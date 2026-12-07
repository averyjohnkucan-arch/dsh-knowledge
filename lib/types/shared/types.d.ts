/**
 * Shared vocabulary for the knowledge service, its tools, and the browser
 * panel. Request/response shapes are plain JSON; the service owns all
 * validation.
 * @module dsh-knowledge/shared/types
 */
export type BaseKind = 'internal' | 'folder' | 'sharepoint';
export interface SmbTarget {
    server: string;
    share: string;
    /** Path prefix inside the share ('' for the root). */
    prefix: string;
}
export interface FolderSource {
    kind: 'folder';
    /** Absolute path on the DSH host. */
    root: string;
    /** Optional SMB coordinates used for per-user ACL checks. */
    smb?: SmbTarget;
}
export interface SharePointSource {
    kind: 'sharepoint';
    siteId: string;
    driveId: string;
    siteUrl?: string;
}
export type BaseSource = FolderSource | SharePointSource;
export interface BaseSummary {
    id: string;
    name: string;
    kind: BaseKind;
    shared?: boolean;
    source?: BaseSource;
    documentCount: number;
    chunkCount: number;
    createdAt: number;
    updatedAt: number;
}
export type DocumentStatus = 'pending' | 'parsing' | 'indexing' | 'ready' | 'failed';
export interface DocumentSummary {
    id: string;
    baseId: string;
    title: string;
    relPath: string;
    mime: string;
    status: DocumentStatus;
    error?: string;
    pages: number;
    chunkCount: number;
    size: number;
    mtime: number;
    updatedAt: number;
}
export interface ChunkRecord {
    id: string;
    documentId: string;
    baseId: string;
    index: number;
    text: string;
    heading: string;
    pageStart: number | null;
    pageEnd: number | null;
    charStart: number;
    charEnd: number;
    tokens: number;
    sha256: string;
}
export interface SearchHit {
    chunkId: string;
    documentId: string;
    baseId: string;
    title: string;
    heading: string;
    text: string;
    pageStart: number | null;
    pageEnd: number | null;
    score: number;
    lexicalScore: number | null;
    vectorScore: number | null;
    citation: string;
}
export interface SearchResponse {
    hits: SearchHit[];
    mode: 'lexical' | 'vector' | 'hybrid';
    tookMs: number;
    acl?: {
        checked: number;
        hidden: number;
        ms: number;
        mode: 'prefilter' | 'postfilter';
    };
    reranked?: boolean;
}
export interface IngestReport {
    documentId: string;
    title: string;
    status: 'ready' | 'failed' | 'unchanged';
    chunks: number;
    pages: number;
    error?: string;
    ms: number;
}
export interface CreateBaseRequest {
    name: string;
    kind: BaseKind;
    source?: {
        root?: string;
        smb?: SmbTarget;
        siteId?: string;
        driveId?: string;
        siteUrl?: string;
    };
}
export type AuthMode = 'none' | 'local' | 'ad';
export interface SessionUser {
    id: string;
    name: string;
    kind: 'local' | 'ad';
    groups: string[];
    permissions: string[];
}
export interface AuthStatus {
    mode: AuthMode;
    signedIn: boolean;
    user?: {
        id: string;
        name: string;
        kind: 'local' | 'ad';
        groups: string[];
        permissions: string[];
    };
    canConfigure: boolean;
}
export interface ServerStats {
    bases: number;
    documents: number;
    chunks: number;
    vectors: number;
    sqliteBytes: number;
    rawBytes: number;
}
