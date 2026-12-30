/**
 * Model-facing knowledge tools. The tools consume the host `knowledge`
 * service and publish nothing themselves, so this row sits as an ordinary
 * tool plugin beside the service it reaches (the same split the goal and
 * interconnect tools use against their host services).
 * @module dsh-knowledge/tool-knowledge
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerBridge } from '../bridge.js'
import { splitChatReaderRequired } from './chat-reader-admission.js'
import { registerToolAccess } from './tool-access.js'
import { registerChatCitations } from './chat-citations.js'
import { registerAutoRetrieve } from './auto-retrieve.js'
import { registerActivity } from './research-activity.js'
import { registerResearchMode } from './research-mode.js'
import { registerResearchTool } from './research-tool.js'
import { registerSearchTool } from './search-tool.js'
import { registerLibraryTools } from './library-tools.js'
import { registerDocumentTools } from './document-tools.js'
import { registerPruneTool } from './prune-tool.js'
import { indexHandler, registerIndexHost } from './index-host.js'

export { knowledgeDestructiveApprovalReason } from './tool-access.js'
export type { AnswerCheck, AnswerDecision, AnswerPrompt, GroundedAnswer } from './answer-check.js'
export { autoRetrieveBackground, buildAutoRetrieveMessage, foldBackground, userTextOf, type AutoRetrieveBackground } from './auto-retrieve.js'
export { citeChat, turnReferences } from './chat-citations.js'
export {
  clipAroundQuery, clipRange, cropAroundRange, portableEvidence, renderKnowledgeDocumentPage, renderKnowledgeEvidence,
  renderKnowledgeReadResult, renderKnowledgeSearchResult, searchDiagnostics, SEARCH_RENDER_MAX_TOKENS,
} from './render.js'
export { channel, exchange, MAX_INDEX_EVENTS, privatePath, serveIndex, type Channel, type IndexEndpoint } from './index-channel.js'
export { indexHandler, registerIndexHost } from './index-host.js'

/** Services required before the tools can register. */
export const inject = ['knowledge', 'tools', 'systemPrompt']

export function apply(ctx: Context): void {
  registerIndexHost(ctx)
  // Signed-in deployments share one model surface. Keep the standalone
  // operator tools for trusted legacy profiles without reader delegation.
  if (splitChatReaderRequired() || process.env.DSH_KNOWLEDGE_GROUNDED === '1') {
    const origin = ctx.knowledge.citationOrigin()
    if (!origin) throw new Error('A public Knowledge origin is required for reader chat.')
    registerBridge(ctx, indexHandler(ctx), origin)
    return
  }
  registerResearchMode(ctx)
  registerToolAccess(ctx)
  registerChatCitations(ctx)
  registerActivity(ctx)
  registerSearchTool(ctx)
  registerResearchTool(ctx)
  registerLibraryTools(ctx)
  registerDocumentTools(ctx)
  registerPruneTool(ctx)
  registerAutoRetrieve(ctx)
}
