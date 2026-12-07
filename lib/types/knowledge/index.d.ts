/**
 * The host knowledge service (`ctx.knowledge`): durable bases/documents/chunks
 * in SQLite, OCR ingestion to Markdown, hybrid retrieval, AD-authenticated
 * per-user access control, folder and SharePoint sources, and the
 * `/knowledge/*` JSON API.
 * @module dsh-knowledge/knowledge
 */
import { Service } from '@deepseek-ai/cordis';
import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthStatus, BaseSummary, DocumentSummary, IngestReport, SearchResponse, ServerStats, SessionUser } from '../shared/types.js';
import type { Config } from './config.js';
import { HttpError } from './http.js';
declare module '@deepseek-ai/cordis' {
    interface Context {
        knowledge: KnowledgeService;
    }
}
export declare class KnowledgeService extends Service {
    static inject: string[];
    private readonly baseConfig;
    private readonly ready;
    private resolveReady;
    private store;
    private ingestor;
    private retriever;
    private access;
    private ocr;
    private ad;
    private policy;
    private adConfig;
    private folderSource;
    private overrides;
    private syncTimer;
    private readonly syncing;
    constructor(ctx: Context, config: Config);
    protected [Service.init](): Promise<void>;
    whenReady(): Promise<void>;
    config(): Config;
    configForBase(baseId: string): Config;
    private loadOverrides;
    private configureAuth;
    private buildOcr;
    private modelCacheDir;
    private startFolderTimer;
    private syncFolderQuietly;
    private user;
    authStatus(req: IncomingMessage): AuthStatus;
    requirePermission(req: IncomingMessage, permission: string): SessionUser;
    private requireRead;
    login(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>): Promise<AuthStatus>;
    /** True when no admin password exists yet and the first one may be set. */
    bootstrapAllowed(req: IncomingMessage): boolean;
    logout(req: IncomingMessage, res: ServerResponse): Promise<{
        signedOut: boolean;
    }>;
    private entraGroups;
    status(req: IncomingMessage): {
        version: string;
        auth: AuthStatus;
        stats: ServerStats;
    };
    stats(): ServerStats;
    settings(): Record<string, unknown>;
    updateSettings(req: IncomingMessage, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    listBases(req: IncomingMessage): BaseSummary[];
    createBase(req: IncomingMessage, body: Record<string, unknown>): Promise<BaseSummary>;
    deleteBase(req: IncomingMessage, baseId: string): {
        deleted: boolean;
    };
    updateBase(req: IncomingMessage, baseId: string, body: Record<string, unknown>): BaseSummary;
    listDocuments(req: IncomingMessage, baseId: string): Promise<DocumentSummary[]>;
    importDocument(req: IncomingMessage, baseId: string, body: Record<string, unknown>): Promise<IngestReport>;
    deleteDocument(req: IncomingMessage, documentId: string): {
        deleted: boolean;
    };
    syncBase(req: IncomingMessage, baseId: string): Promise<unknown>;
    search(req: IncomingMessage, baseId: string, body: Record<string, unknown>): Promise<SearchResponse>;
    documentViewer(req: IncomingMessage, documentId: string): Promise<Record<string, unknown>>;
    sendRaw(req: IncomingMessage, res: ServerResponse, documentId: string): Promise<void>;
    sendMarkdown(req: IncomingMessage, res: ServerResponse, documentId: string): Promise<void>;
    toolSearch(query: string, baseId?: string, topK?: number): Promise<SearchResponse>;
    toolListBases(): BaseSummary[];
    toolRead(citation: string, offset?: number): Promise<string>;
    resolveSharePoint(body: Record<string, unknown>): Promise<{
        siteId: string;
        driveId: string;
    }>;
}
/** Marker used by the loader to keep the import graph stable. */
export declare const SERVICE_NAME = "knowledge";
export default KnowledgeService;
export { HttpError };
