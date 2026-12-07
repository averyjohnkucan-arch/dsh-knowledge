/**
 * Markdown-aware chunking with exact source offsets.
 *
 * Blocks are the unit of structure: headings, paragraphs, lists, tables, code
 * fences and page markers. A chunk is a contiguous slice of the document
 * Markdown, so `charStart`/`charEnd` always point at the exact text a citation
 * will highlight. Overlap is produced by starting the next chunk inside the
 * previous chunk's range — never by synthesizing duplicated text.
 * @module dsh-knowledge/knowledge/chunk
 */
export interface Block {
    kind: 'heading' | 'paragraph' | 'list' | 'table' | 'code';
    text: string;
    start: number;
    end: number;
    page: number | null;
    headingLevel?: number;
}
export interface ChunkDraft {
    index: number;
    text: string;
    heading: string;
    pageStart: number | null;
    pageEnd: number | null;
    charStart: number;
    charEnd: number;
    tokens: number;
}
export interface ChunkOptions {
    chunkSize: number;
    chunkOverlap: number;
}
/** Rough token count: Latin words ×1.3 plus one token per CJK character. */
export declare function estimateTokens(text: string): number;
/** Split Markdown into structural blocks with exact offsets and page numbers. */
export declare function splitBlocks(markdown: string): Block[];
/** Produce chunks covering `markdown` in order, with overlap. */
export declare function chunkMarkdown(markdown: string, options: ChunkOptions): ChunkDraft[];
