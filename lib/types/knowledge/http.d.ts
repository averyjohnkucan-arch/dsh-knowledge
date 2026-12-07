/**
 * JSON HTTP surface for the knowledge service, served same-origin at
 * `/knowledge/*`. Every response uses `{ ok: true, value }` or
 * `{ ok: false, error: { code, message } }`.
 * @module dsh-knowledge/knowledge/http
 */
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver';
import type { KnowledgeService } from './index.js';
export declare function knowledgeRoute(service: KnowledgeService): WebRoute;
declare class HttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string);
}
export declare function parseCookies(header: string | undefined): Record<string, string>;
export { HttpError };
