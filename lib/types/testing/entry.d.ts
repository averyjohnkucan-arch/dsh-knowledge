/**
 * Test-only entry: re-exports the core modules so `node --test` can exercise
 * them from the built ESM bundle (the plugin entries are not importable
 * pieces). Not part of the plugin surface.
 */
export { Store, sha256Hex } from '../knowledge/store.js';
export { chunkMarkdown, splitBlocks, estimateTokens } from '../knowledge/chunk.js';
export { parseFile, isSupported, mimeFor } from '../knowledge/parse.js';
export { ExternalOcr, DisabledOcr, TesseractOcr, OvisOcr, OvisFallbackOcr, discoverOvis } from '../knowledge/ocr.js';
export { createEmbedder, normalize, dot } from '../knowledge/embed.js';
export { Retriever } from '../knowledge/retrieve.js';
export { Ingestor } from '../knowledge/ingest.js';
export { FolderSource } from '../knowledge/sources/folders.js';
export { GraphClient, syncSharePoint } from '../knowledge/sources/sharepoint.js';
export { AccessController, setTicket, clearTicket } from '../knowledge/acl.js';
export { hashPassword, verifyPassword } from '../knowledge/auth/local.js';
export { MockAdBackend, SambaAdBackend } from '../knowledge/auth/ad.js';
export { loadPolicy, permissionsFor } from '../knowledge/auth/policy.js';
export { resolveConfig, DEFAULT_CONFIG, migrateLegacyConfig } from '../knowledge/config.js';
export { citationPath, parseCitation, isKnowledgeCitationPath } from '../shared/citations.js';
