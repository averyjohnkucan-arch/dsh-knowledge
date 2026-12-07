/**
 * Document parsing: everything becomes Markdown before it reaches the chunker.
 *
 * Text-layer PDFs keep their per-page text; pages with little or no text are
 * rasterized (mupdf) and OCR'd. Office formats are converted to Markdown
 * (mammoth/turndown for docx/html, jszip XML walks for pptx/xlsx/epub).
 * Page boundaries are preserved as `<!-- page: N -->` markers so chunks and
 * citations can point at the page they came from.
 * @module dsh-knowledge/knowledge/parse
 */
import type { OcrEngine } from './ocr.js';
export interface ParsedDocument {
    markdown: string;
    pages: number;
    /** Pages that needed OCR (0 when the text layer was complete). */
    ocrPages: number;
    warnings: string[];
}
export interface ParseOptions {
    ocr: OcrEngine;
    ocrEnabled: boolean;
    ocrLanguage: string;
    ocrMinTextChars: number;
}
export declare function extensionOf(name: string): string;
export declare function isSupported(name: string): boolean;
export declare function mimeFor(name: string): string;
/** Parse one file. Throws with a user-facing message on unsupported/failed input. */
export declare function parseFile(name: string, buffer: Uint8Array, options: ParseOptions): Promise<ParsedDocument>;
