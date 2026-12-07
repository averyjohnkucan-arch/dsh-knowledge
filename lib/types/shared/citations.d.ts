/**
 * Citation hooks and link shapes shared by the service, tools and panel.
 *
 * The model writes `[[cite:<chunkId>]]` beside a supported claim; evidence
 * producers (search results) resolve it to a viewer URL. The viewer verifies
 * the chunk id and content hash against the stored document revision before
 * highlighting anything, so a stale or fabricated reference cannot point at
 * the wrong text.
 * @module dsh-knowledge/shared/citations
 */
export declare const CITATION_INSTRUCTION: string;
export declare function citationPath(documentId: string, chunkId: string, revision: string): string;
export declare function isKnowledgeCitationPath(path: string): boolean;
export declare function parseCitation(href: string, origin?: string): string | undefined;
export declare function originalSourceUrl(documentId: string, origin?: string): string;
