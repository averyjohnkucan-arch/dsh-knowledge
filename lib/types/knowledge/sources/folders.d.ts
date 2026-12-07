/**
 * External folder sources: scan the configured root, ingest new/changed files,
 * remove documents whose files disappeared, and report per-file results.
 * Symlinks are not followed; hidden VCS/tooling directories are skipped.
 * @module dsh-knowledge/knowledge/sources/folders
 */
import type { Ingestor } from '../ingest.js';
import type { Store } from '../store.js';
export interface FolderSyncReport {
    created: number;
    updated: number;
    unchanged: number;
    deleted: number;
    failed: number;
    items: Array<{
        path: string;
        action: 'created' | 'updated' | 'unchanged' | 'deleted' | 'failed';
        error?: string;
    }>;
}
export declare class FolderSource {
    private readonly store;
    private readonly ingestor;
    constructor(store: Store, ingestor: Ingestor);
    scan(root: string): Promise<Array<{
        absPath: string;
        relPath: string;
        size: number;
        mtime: number;
    }>>;
    sync(baseId: string, root: string): Promise<FolderSyncReport>;
}
