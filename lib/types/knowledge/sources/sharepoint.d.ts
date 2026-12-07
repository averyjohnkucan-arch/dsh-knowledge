/**
 * SharePoint (Microsoft Graph) source: app-only token, delta sync over the
 * site's default drive, download and ingest of supported files, and
 * permission snapshots per item for per-user retrieval.
 *
 * The HTTP client is injectable so tests can run against a fixture server and
 * deployments can route through a proxy.
 * @module dsh-knowledge/knowledge/sources/sharepoint
 */
import type { SharePointConfig } from '../config.js';
import type { SharePointSource } from '../../shared/types.js';
import type { Ingestor } from '../ingest.js';
import type { Store } from '../store.js';
export declare class GraphClient {
    private readonly config;
    private readonly fetchImpl;
    private cached;
    constructor(config: SharePointConfig, fetchImpl?: typeof fetch);
    token(): Promise<string>;
    private graph;
    get<T>(path: string): Promise<T>;
    download(itemId: string, driveId: string): Promise<{
        data: Uint8Array;
        name: string;
    }>;
    /**
     * Resolve a SharePoint site URL or a OneDrive target to its drive.
     * OneDrive targets: a UPN (`alice@contoso.com`) or a personal-site URL
     * (`https://contoso-my.sharepoint.com/personal/alice_contoso_com`).
     */
    resolveDrive(target: string): Promise<{
        siteId: string;
        driveId: string;
        oneDrive?: boolean;
    }>;
}
export interface SharePointSyncReport {
    created: number;
    updated: number;
    deleted: number;
    failed: number;
    items: Array<{
        path: string;
        action: string;
        error?: string;
    }>;
}
export declare function syncSharePoint(store: Store, ingestor: Ingestor, baseId: string, source: SharePointSource, client: GraphClient): Promise<SharePointSyncReport>;
export declare function itemDigest(data: Uint8Array): string;
