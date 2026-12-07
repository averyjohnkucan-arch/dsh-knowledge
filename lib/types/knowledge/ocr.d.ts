/**
 * OCR engine for scanned pages. Two providers:
 * - `tesseract`: tesseract.js in-process (WASM), weights cached on disk.
 * - `external`: POST { image: base64, language } to an operator-provided
 *   endpoint returning { text }.
 * The engine is lazy, keyed by language, and disposed after an idle period so
 * a long-idle Harness does not keep OCR workers resident.
 * @module dsh-knowledge/knowledge/ocr
 */
export interface PdfPageText {
    page: number;
    text: string;
}
export interface PdfOcrResult {
    pages: PdfPageText[];
    ocrPages: number;
    warnings: string[];
    complete: boolean;
}
export interface OcrEngine {
    recognize(image: Uint8Array, language: string): Promise<string>;
    /** Whole-document OCR, when the engine provides a better path than per-page images. */
    recognizePdf?(pdf: Uint8Array): Promise<PdfOcrResult>;
    dispose(): Promise<void>;
}
export declare class TesseractOcr implements OcrEngine {
    private readonly cacheDir;
    private worker;
    private language;
    private timer;
    constructor(cacheDir: string);
    private getWorker;
    recognize(image: Uint8Array, language: string): Promise<string>;
    private arm;
    dispose(): Promise<void>;
}
export declare class ExternalOcr implements OcrEngine {
    private readonly endpoint;
    private readonly apiKey;
    private readonly fetchImpl;
    constructor(endpoint: string, apiKey: string, fetchImpl?: typeof fetch);
    recognize(image: Uint8Array, language: string): Promise<string>;
    dispose(): Promise<void>;
}
export declare class DisabledOcr implements OcrEngine {
    recognize(): Promise<string>;
    dispose(): Promise<void>;
}
export interface OvisOptions {
    python: string;
    packageDir: string;
    modelDir: string;
    timeoutMs: number;
    dpi: number;
    /** Model load budget before the first page; the rest of the queue waits. */
    startupTimeoutMs?: number;
}
/**
 * The tuned OvisOCR3 pipeline (`ovisocr3_pipeline worker`), spoken to over
 * newline-delimited JSON. The worker loads its model once and serves requests
 * in order; the first document pays the model startup cost.
 */
export declare class OvisOcr implements OcrEngine {
    private readonly options;
    private child;
    private queue;
    private buffer;
    private readonly pending;
    private nextId;
    private stderr;
    private started;
    constructor(options: OvisOptions);
    recognize(): Promise<string>;
    recognizePdf(pdf: Uint8Array): Promise<PdfOcrResult>;
    private serialize;
    private ensureWorker;
    private onData;
    private onLine;
    private request;
    dispose(): Promise<void>;
}
/** Locate the managed OvisOCR3 install (package + venv + verified model). */
export declare function discoverOvis(dshHomeDir: string): Promise<OvisOptions | undefined>;
export interface OvisFallbackOptions {
    primary: OcrEngine & {
        recognizePdf(pdf: Uint8Array): Promise<PdfOcrResult>;
    };
    fallback: OcrEngine;
    /** How long to skip the primary after a failure (GPU busy, driver reset...). */
    cooldownMs: number;
    /** Skip the primary while the GPU has less free memory than this. */
    minFreeMiB: number;
}
/** Runs OvisOCR3 when the NVIDIA GPU can take it, otherwise degrades to the
 *  fallback engine (tesseract or an external OCR endpoint) — per document. */
export declare class OvisFallbackOcr implements OcrEngine {
    private readonly options;
    private downUntil;
    constructor(options: OvisFallbackOptions);
    recognizePdf(pdf: Uint8Array): Promise<PdfOcrResult>;
    recognize(image: Uint8Array, language: string): Promise<string>;
    dispose(): Promise<void>;
}
