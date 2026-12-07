// src/tool-knowledge/index.ts
import { defineTool } from "@deepseek-ai/dsh-tools";
var inject = ["knowledge", "tools"];
var citationHint = "Cite each supported claim inline with the citation URL of the passage you used, copied exactly from the result.";
var output = {
  schema: { type: "object", additionalProperties: false, properties: { result: { type: "string", required: true } } },
  render: (_args, value) => [{ type: "text", text: value.result }]
};
function apply(ctx) {
  const knowledge = ctx.knowledge;
  ctx.tools.register(defineTool({
    name: "knowledge_search",
    description: 'Search the knowledge base for passages relevant to a query and return ranked excerpts with citations. Use it proactively whenever the user asks about internal documents, policies, procedures, numbers or anything that may have been indexed, even if they never say "knowledge base". Returns JSON with hits (title, heading, pages, text, citation). ' + citationHint,
    parameters: {
      query: { type: "string", required: true, description: "What to look for." },
      baseId: { type: "string", description: "Optional base id to restrict the search." },
      topK: { type: "number", description: "Maximum passages to return (default 4)." }
    },
    output,
    async execute(args) {
      const result = await knowledge.toolSearch(args.query, args.baseId, args.topK);
      return { result: JSON.stringify(result) };
    }
  }));
  ctx.tools.register(defineTool({
    name: "knowledge_read_document",
    description: "Read the Markdown of an indexed document, or a passage around a citation. Use it after knowledge_search when the excerpt is not enough.",
    parameters: {
      citation: { type: "string", required: true, description: "A citation URL returned by knowledge_search." },
      offset: { type: "number", description: "Character offset to start reading from." }
    },
    output,
    async execute(args) {
      const result = await knowledge.toolRead(args.citation, args.offset);
      return { result };
    }
  }));
  ctx.tools.register(defineTool({
    name: "knowledge_list_bases",
    description: "List the knowledge bases available in this Harness, with document and chunk counts.",
    parameters: {},
    output,
    async execute() {
      return { result: JSON.stringify(knowledge.toolListBases()) };
    }
  }));
  ctx.tools.register(defineTool({
    name: "knowledge_stats",
    description: "Report knowledge-base counts (bases, documents, chunks, vectors) and storage size.",
    parameters: {},
    output,
    async execute() {
      return { result: JSON.stringify(knowledge.stats()) };
    }
  }));
}
export {
  apply,
  inject
};
//# sourceMappingURL=index.js.map
