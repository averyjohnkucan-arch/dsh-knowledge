/**
 * Model-facing knowledge tools. They consume the host `knowledge` service and
 * register nothing else, matching the usual tool-plugin split.
 * @module dsh-knowledge/tool-knowledge
 */
import type { Context } from '@deepseek-ai/cordis';
export declare const inject: string[];
export declare function apply(ctx: Context): void;
