/**
 * Same-origin JSON client for the knowledge HTTP surface.
 * @module dsh-knowledge/ui/client/api
 */
export interface ApiAuthStatus {
    mode: 'none' | 'local' | 'ad';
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
export interface ApiBase {
    id: string;
    name: string;
    kind: 'internal' | 'folder' | 'sharepoint';
    shared?: boolean;
    source?: {
        kind: string;
        root?: string;
        smb?: {
            server: string;
            share: string;
            prefix: string;
        };
        siteId?: string;
        driveId?: string;
    };
    documentCount: number;
    chunkCount: number;
}
export interface ApiDocument {
    id: string;
    baseId: string;
    title: string;
    relPath: string;
    mime: string;
    status: string;
    error?: string;
    pages: number;
    chunkCount: number;
    size: number;
    updatedAt: number;
}
export interface ApiHit {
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
export interface ApiSearch {
    hits: ApiHit[];
    mode: string;
    tookMs: number;
    acl?: {
        checked: number;
        hidden: number;
        ms: number;
    };
    reranked?: boolean;
}
export interface ApiDocumentView {
    document: {
        id: string;
        title: string;
        relPath: string;
        revision: string;
        pages: number;
        status: string;
    };
    markdown: string;
    revision: string;
    chunks: Array<{
        id: string;
        index: number;
        heading: string;
        pageStart: number | null;
        pageEnd: number | null;
        charStart: number;
        charEnd: number;
    }>;
}
export declare class KnowledgeApi {
    private request;
    status(): Promise<{
        auth: ApiAuthStatus;
        stats: {
            bases: number;
            documents: number;
            chunks: number;
        };
    }>;
    login(body: {
        username?: string;
        password: string;
    }): Promise<ApiAuthStatus>;
    logout(): Promise<unknown>;
    bases(): Promise<ApiBase[]>;
    createBase(body: unknown): Promise<ApiBase>;
    updateBase(id: string, body: {
        name?: string;
        shared?: boolean;
    }): Promise<ApiBase>;
    deleteBase(id: string): Promise<unknown>;
    documents(baseId: string): Promise<ApiDocument[]>;
    importDocument(baseId: string, body: unknown): Promise<unknown>;
    sync(baseId: string): Promise<unknown>;
    search(query: string, baseId?: string, topK?: number): Promise<ApiSearch>;
    document(documentId: string): Promise<ApiDocumentView>;
    settings(): Promise<Record<string, unknown>>;
    saveSettings(body: unknown): Promise<Record<string, unknown>>;
    resolveSharePoint(siteUrl: string): Promise<{
        siteId: string;
        driveId: string;
    }>;
    stats(): Promise<Record<string, number>>;
    rawUrl(documentId: string): string;
}
