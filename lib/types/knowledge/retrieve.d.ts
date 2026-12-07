/**
 * Hybrid retrieval: lexical BM25 and (when an embedder is configured) vector
 * cosine, fused by weighted reciprocal rank fusion, optionally reranked by a
 * remote cross-encoder, then filtered through the caller's access checker.
 *
 * Access is applied twice: candidates are filtered before ranking (so a hit
 * the user cannot open never consumes a result slot), and the final winners
 * are re-checked after ranking and reranking.
 * @module dsh-knowledge/knowledge/retrieve
 */
import type { SearchResponse } from '../shared/types.js';
import type { Config } from './config.js';
import { normalize } from './embed.js';
import type { Store } from './store.js';
export type AccessCheck = (documentIds: string[]) => Promise<Set<string>>;
export interface SearchOptions {
    query: string;
    baseIds: string[];
    topK: number;
    mode: 'auto' | 'hybrid' | 'vector' | 'lexical';
    /**
     * Access-control strategy. `prefilter` checks the candidate pool before
     * fusion (steady, predictable); `postfilter` fuses first and checks the
     * ranked list only until enough visible hits are collected (fewer ACL
     * probes when much of the corpus is hidden).
     */
    aclMode?: 'prefilter' | 'postfilter';
}
export declare class Retriever {
    private readonly store;
    private readonly config;
    private readonly vectorCache;
    private readonly fetchImpl;
    constructor(store: Store, config: () => Config, fetchImpl?: typeof fetch);
    invalidate(baseId?: string): void;
    search(options: SearchOptions, access?: AccessCheck): Promise<SearchResponse>;
    private embedder;
    private vectorLane;
    private rerank;
}
export { normalize };
