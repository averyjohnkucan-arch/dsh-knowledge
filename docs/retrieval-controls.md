# Retrieval controls

## Automatic retrieval mode

`autoRetrieveMode` decides when the plugin injects background evidence:

| mode | behavior |
|---|---|
| `every` (default) | search automatically on each user message (throttled by topic/interval) |
| `first` | only the first message of a session; later turns rely on explicit `knowledge_search` |
| `manual` | never automatic — the model must call `knowledge_search` |

Configure per profile/base in the RAG settings panel or `cordis.patch.yml`
(`autoRetrieveMode: every|first|manual`). `autoRetrieve: false` still disables
the feature entirely.

## Tool schema

`knowledge_search` lists every configured base (`Name (id)`) in its
description and accepts:

- `query` — a model-written search string, **or**
- `userMessage` — the user's latest message verbatim (used for the vector query),
- `keywords[]` — a few extra terms added as variants (max 3),
- `baseIds[]` — search a subset; omit to search all.

In `manual` mode the description tells the model to search the internal bases
before any web search.

## Adaptive passage count

Automatic retrieval no longer injects a fixed three passages. It inspects the
score distribution: one clear winner with a distant second injects only that
passage; a tight cluster injects up to six (average ~3–4). Same-topic
follow-ups still inject at most one new delta.

## Omitting irrelevant results (optional second step)

After a search the model may call `knowledge_omit_results` with the `chunkIds`
it judged irrelevant (or `confirmNone: true` to keep everything). Omitted
chunks are excluded from future `knowledge_search` results and auto-retrieval
for that agent.

Cost and limits:

- one extra tool round-trip (small prefill penalty);
- DSH 0.2.2-rc.4 has no API to rewrite already-rendered context, so the
  previously returned text remains until normal compaction — only future
  retrieval is filtered. The tool description states this explicitly.
- thinking cannot be toggled per tool call by the plugin; that remains a
  model/session setting.
