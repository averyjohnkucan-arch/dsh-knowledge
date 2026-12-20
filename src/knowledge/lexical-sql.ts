import type { DatabaseSync } from 'node:sqlite'
import { CHUNK_COLUMNS, type ChunkRow, rowToChunk } from './chunk-row.js'
import type { LexicalReader } from './lexical-reader.js'
import { compileTerms, extractFtsTokens, type LexicalRow, rankRows } from './lexical-scoring.js'
import { docFilterSql, throwIfDeadlineExpired, type LaneResult, type RetrievalDocumentFilter } from './retrieval-lane.js'

// Long short-token queries can exceed SQLite's expression-depth limit
// with a flat AND chain. Balance the predicates without dropping terms.
function allPredicates(predicate: string, count: number): string {
  if (count === 0) return ''
  if (count === 1) return predicate
  const left = Math.floor(count / 2)
  return `(${allPredicates(predicate, left)} AND ${allPredicates(predicate, count - left)})`
}

/** `%`-wrapped LIKE pattern matching `token` as a literal substring. */
function toLikePattern(token: string): string {
  return `%${token.replace(/[\\%_]/g, ch => `\\${ch}`)}%`
}

function quoteFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`
}

interface LexicalRequest {
  query: string
  baseIds: readonly string[]
  limit: number
  filter?: RetrievalDocumentFilter
  deadlineAt?: number
  signal?: AbortSignal
}

/** Build the corpus count and candidate predicates from the same scope. */
function selection({ baseIds: scope, filter, deadlineAt, signal }: LexicalRequest) {
  const docFilter = docFilterSql(filter, 'c.doc_id')
  const baseSql = 'c.base_id IN (SELECT value FROM json_each(?))'
  const bases = JSON.stringify(scope)
  const deadlineSql = deadlineAt !== undefined || signal ? ' AND knowledge_before_deadline(?, c.rowid)' : ''
  const scopeSql = `${baseSql}${docFilter?.sql ?? ''}${deadlineSql}`
  const params: Array<string | number> = [bases, ...(docFilter?.params ?? []), ...(deadlineSql ? [deadlineAt ?? Number.MAX_SAFE_INTEGER] : [])]
  // Count exclusions by primary key. Scanning the entire chunk table
  // for each omitted passage would lose the aggregate-count fast path.
  const counts = filter?.excludeChunkIds?.length ? docFilterSql({ ...filter, excludeChunkIds: undefined }, 'c.doc_id') : docFilter
  const countTable = counts ? 'passage_count_doc' : 'passage_count_base'
  const countScope = `${baseSql}${counts?.sql ?? ''}`
  const countParams = [bases, ...(counts?.params ?? [])]
  const count = { sql: `SELECT coalesce(sum(n), 0) AS c FROM ${countTable} c WHERE ${countScope}`, params: countParams }
  if (filter?.excludeChunkIds?.length) {
    count.sql = `SELECT (${count.sql}) - (SELECT count(*) FROM chunk c WHERE c.chunk_id IN (SELECT value FROM json_each(?)) AND ${countScope}) AS c`
    count.params = [...countParams, JSON.stringify(filter.excludeChunkIds), ...countParams]
  }
  return { count, params, scopeSql }
}

export async function executeLexical(db: DatabaseSync, reader: LexicalReader, request: LexicalRequest): Promise<LaneResult> {
  const { query, baseIds, limit, filter, deadlineAt, signal } = request
  throwIfDeadlineExpired(deadlineAt)
  if (baseIds.length === 0) return { total: 0, hits: [] }
  if (filter?.docIds !== undefined && filter.docIds.length === 0) return { total: 0, hits: [] }
  // An empty query must never scan the whole corpus (LIKE '%%' matches
  // everything) — the service layer guards too, but the lane stands alone.
  if (query.trim().length === 0) return { total: 0, hits: [] }
  const { count, params, scopeSql } = selection(request)
  const compiled = compileTerms(query, filter)
  const { shortTerms, matchTerms, rankedShort, focus, terms, timing } = compiled
  if (!matchTerms.length && !rankedShort.length) {
    // Cherry's bm25LikeSearch: nothing trigram-indexable (e.g. a bare
    // two-character CJK term) — a pure LIKE scan with one AND-ed filter per
    // token (a single whole-query pattern would demand a verbatim contiguous
    // substring), ordered by text length (dense chunks first) with a
    // length-based score as the relevance proxy.
    const tokens = shortTerms.length ? shortTerms : [...new Set(extractFtsTokens(query))]
    if (tokens.length === 0) return { total: (await reader.execute(db, { count, deadline: deadlineAt }, signal)).total, hits: [] }
    const filters = allPredicates(`(c.search_text LIKE ? ESCAPE '\\' OR c.context LIKE ? ESCAPE '\\')`, tokens.length)
    const sql = `
      SELECT ${CHUNK_COLUMNS}, length(c.search_text) AS score_length FROM chunk c
      WHERE ${scopeSql} AND ${filters}
      ORDER BY score_length ASC, c.chunk_id ASC
      LIMIT ?
    `
    for (const token of tokens) {
      const pattern = toLikePattern(token)
      params.push(pattern, pattern)
    }
    params.push(limit)
    const { rows, total } = await reader.execute<ChunkRow & { score_length: number }>(
      db, { count, deadline: deadlineAt, main: { sql, params } }, signal)
    return {
      total,
      hits: rows.map(row => ({
        ...rowToChunk(row),
        score: 1024 / (1024 + Math.max(1, row.score_length)),
      })),
    }
  }
  const matchQuery = matchTerms.map(quoteFtsTerm).join(' OR ') || '""'
  // A short acronym in a question can match inside an unrelated word
  // (DC in "broadcast"). Such a hit would suppress the relaxed search.
  // Retain substring semantics for terse filters, codes and mixed scripts.
  const acronym = shortTerms.length === 1 && /^[a-z]{2}$/i.test(shortTerms[0]) && terms.length >= 3
    && /\?/.test(query) && matchTerms.every(t => /^[a-z]+$/i.test(t))
  const shortFilters = acronym
    ? "(' ' || lower(c.search_text) || ' ') GLOB ?"
    : allPredicates(`(c.search_text LIKE ? ESCAPE '\\')`, shortTerms.length)
  const shortParams = acronym ? ['*[^a-z0-9_]' + shortTerms[0].toLowerCase() + '[^a-z0-9_]*'] : shortTerms.map(toLikePattern)
  const words = terms.map(quoteFtsTerm).join(' OR ')
  const pool = words && limit > 0 && (timing || terms.length > 1) ? Math.max(160, limit) : limit
  // Both pools share the same snapshot and apply scope, exclusions and
  // short identifiers before LIMIT. Carry only row keys through the sort.
  const statement = (strict: boolean) => {
    const predicate = strict && shortFilters ? ' AND ' + shortFilters : ''
    const suffix = [...(strict ? shortParams : []), limit]
    const trigram = (expression: string) => `SELECT c.fts_rowid AS rid, bm25(chunk_fts) AS r
      FROM chunk_fts JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
      WHERE ${scopeSql} AND chunk_fts MATCH ${expression}${predicate} ORDER BY r LIMIT ?`
    if (!words) return {
      sql: `WITH fragments AS MATERIALIZED (${trigram('?')})
        SELECT ${CHUNK_COLUMNS}, r AS fts_score FROM fragments
        JOIN chunk c ON c.fts_rowid = rid ORDER BY r`, params: [...params, matchQuery, ...suffix],
    }
    // BM25 length normalization strongly favors short snippets over pages
    // from a scan. Partially compensate, with a cap for very long chunks.
    // Temper the length penalty on rare terms with a presence bonus. The
    // minimum IDF below 1% document frequency is approximately ln(99).
    // A typo absent from the vocabulary contributes nothing. MATCH returns
    // row keys from the inverted index, never an unfiltered passage.
    // Avoid scanning millions of substring matches for conversational
    // filler if the scoped, distinctive words already supply a shortlist.
    // Keep mixed-script and number searches on both indexes.
    const filtered = [...params, ...suffix.slice(0, -1)]
    const sql = `WITH
      size AS (SELECT sum(n) AS n FROM passage_count_base),
      frequency AS MATERIALIZED (
        SELECT term, doc FROM chunk_word_frequency WHERE term IN (SELECT value FROM json_each(?))
      ), rare AS MATERIALIZED (
        SELECT group_concat('"' || replace(term, '"', '""') || '"', ' OR ') AS expression, group_concat(term, ' ') AS terms FROM frequency
        WHERE doc <= max(5 * (SELECT min(doc) FROM frequency), 0.001 * (SELECT n FROM size))
          AND doc < 0.01 * (SELECT n FROM size)
      ), anchors AS MATERIALIZED (
        SELECT c.fts_rowid AS rid FROM chunk_words JOIN chunk c ON c.fts_rowid = chunk_words.rowid
        WHERE ${scopeSql} AND chunk_words MATCH (SELECT coalesce(expression, '""') FROM rare)${predicate}
      ), focused AS MATERIALIZED (
        SELECT ? AND (SELECT n FROM size) >= 50000 AND (SELECT count(*) FROM anchors) >= ? AS enough
      ), fragments AS MATERIALIZED (
        ${trigram(`(SELECT CASE WHEN enough THEN '""' ELSE ? END FROM focused)`)}
      ),
      words AS MATERIALIZED (
        SELECT c.fts_rowid AS rid, bm25(chunk_words) * (0.76 + 0.00071 * min(length(c.search_text), 1900))
          - CASE WHEN c.fts_rowid IN (SELECT rid FROM anchors) THEN 4.6 ELSE 0 END AS r
        FROM chunk_words JOIN chunk c ON c.fts_rowid = chunk_words.rowid
        WHERE ${scopeSql} AND chunk_words MATCH
          (SELECT CASE WHEN enough THEN expression ELSE ? || coalesce(' OR ' || expression, '') END FROM rare, focused)${predicate}
        ORDER BY r LIMIT ?
      ), best AS (
        SELECT rid, min(r) AS fts_score, min(exact) AS word_score FROM (
          SELECT rid, r, NULL AS exact FROM fragments
          UNION ALL SELECT rid, 1.5 * r, r FROM words
        ) GROUP BY rid ORDER BY fts_score, rid LIMIT ?
      )
      SELECT ${CHUNK_COLUMNS}, fts_score, word_score, (SELECT terms FROM rare) AS rare_terms FROM best
      JOIN chunk c ON c.fts_rowid = rid ORDER BY fts_score, rid`
    return { sql, params: [JSON.stringify(terms), ...filtered, Number(focus), Math.max(1, Math.min(10, limit)),
      ...params, matchQuery, ...suffix, ...params, words, ...suffix.slice(0, -1), pool, pool] }
  }
  const { rows, total } = await reader.execute<LexicalRow>(db, {
    count, deadline: deadlineAt, main: statement(true),
    // Let meaningful MATCH terms rank results when a short filler word
    // would otherwise eliminate all candidates.
    relaxed: shortTerms.length ? statement(false) : undefined,
  }, signal)
  return rankRows(rows, total, limit, compiled)
}
