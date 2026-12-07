/**
 * Embedding providers. Vectors are unit-normalized so the vector lane is a
 * plain dot product. Providers are stateless HTTP; failures are retried with
 * backoff and then surface to the caller (which keeps lexical search working).
 * @module dsh-knowledge/knowledge/embed
 */
import type { Config } from './config.js';
export interface Embedder {
    model: string;
    embed(texts: string[]): Promise<Float32Array[]>;
}
export declare function createEmbedder(config: Config): Embedder | undefined;
export declare function normalize(vector: Float32Array): Float32Array;
export declare function dot(a: Float32Array, b: Float32Array): number;
