import { type ChunkRow, rowToChunk } from './chunk-row.js'
import { comparisonSubjects } from './comparison.js'
import type { LaneHit, LaneResult, RetrievalDocumentFilter } from './retrieval-lane.js'
import { extractStrictIdentifiers, identifierFragments } from './identifier.js'
import { isShortCode, MAX_MATCH_TERMS } from './lexical-query.js'
import { normalizeBm25 } from './retrieval.js'
import { asksForTime, datedEventMatcher, namedSubjectMatcher, nearbyEvidence, QUESTION_WORDS, stripQuestionSuffixes } from './keyword-evidence.js'

/** Extract word/number tokens (Unicode letters, numbers, underscore) from free user text. */
export function extractFtsTokens(query: string): string[] {
  return query.match(/[\p{L}\p{N}_]+/gu) ?? []
}

/** Tokens a trigram index can MATCH: whole words (≥3 chars) and CJK trigram windows. */
function lexicalTerms(query: string) {
  const trigrams: string[] = []
  const words: string[] = []
  // Strip informal openings only in question position. A code in "zone
  // HI" or "U leave" must still participate in the short-token filter.
  const cleaned = stripQuestionSuffixes(query)
    .replace(/^\s*(?:[Hh]i|[Oo]k)\b[,\s!]+(?=\p{L})/u, '')
    .replace(/\b([Cc]an|[Cc]ould|[Ww]ould|[Ww]ill)\s+u\b/g, '$1 you')
  for (const token of extractFtsTokens(cleaned)) {
    const chars = [...token]
    let cursor = 0
    while (cursor < chars.length) {
      const unsegmented = UNSEGMENTED_SCRIPT.test(chars[cursor])
      let end = cursor + 1
      while (end < chars.length && UNSEGMENTED_SCRIPT.test(chars[end]) === unsegmented) end += 1
      const run = chars.slice(cursor, end)
      if (!unsegmented || run.length <= 3) {
        words.push(run.join(''))
      } else {
        for (let start = 0; start + 3 <= run.length; start += 1) trigrams.push(run.slice(start, start + 3).join(''))
      }
      cursor = end
    }
  }
  // Use the same script boundaries for both filters, including e.g. IN报销条款.
  // In a question, "I" is usually a pronoun. Preserve short identifiers
  // in titles such as "Appendix I", and leave all-short searches alone.
  const firstPerson = /\b(?:am|can|could|did|do|have|how|may|might|must|should|shall|was|will|would|if|when|where|why|that)\s+i\b|^\s*i\s+\p{L}/iu.test(cleaned)
  // Preserve punctuated IDs as whole trigram phrases even in a sentence.
  // Mandatory LIKE filters on their fragments would reject sibling passages.
  const identifiers = extractStrictIdentifiers(cleaned)
  const fragments = identifierFragments(identifiers)
  const compounds = identifiers.filter(id => id.kind === 'compound' && /[.:/-]/.test(id.value)).map(id => id.value)
  const short = [...new Set(words.filter(word => [...word].length < 3 && !fragments.has(word.toLowerCase()) &&
    !(firstPerson && /^[iI]$/.test(word)) && !(words.length > 1 && /^vs$/i.test(word)) && !isShortFunctionWord(word)))]
  const long = words.filter(word => [...word].length >= 3)
  const distinct = [...new Set([...compounds, ...queryTerms(cleaned, long, short), ...trigrams])]
  if (distinct.length > MAX_MATCH_TERMS) {
    console.warn(`[dsh-knowledge] BM25 query exceeds the MATCH term cap; shedding the tail (${distinct.length} terms)`)
  }
  // In a multi-part question short terms can describe just one source.
  // Score these as complete words instead of requiring them on every row.
  // Retain terse filters, mixed scripts and explicit qualifiers ("in DC").
  const comparison = /\b(?:compare|versus|between|vs)\b/i.test(cleaned) ||
    (cleaned.includes('?') && /(?:\band\b|,\s+(?:The\s+)?[A-Z])/u.test(cleaned))
  const names = new Set(words.filter(word => /^[A-Z][a-z]+$/.test(word) && !QUESTION_WORDS.has(word.toLowerCase())))
  const multiTerm = !UNSEGMENTED_SCRIPT.test(cleaned) && (comparison || wordTerms(distinct).length > 1)
  const multiCode = short.filter(isShortCode).length > 1 || comparisonSubjects(cleaned).length > 1
  const location = cleaned.match(/\bin\s+([A-Z]{2})[?.!\s]*$/i)?.[1]
  const acronymShort = short.filter(word => /^[A-Z]{2}$/.test(word) || (/^[a-z]{2}$/.test(word) && !SHORT_FUNCTION_WORDS.has(word)))
  const rankedShort = short.filter(word => {
    if (isShortCode(word)) return multiCode
    if (comparison && names.size >= 3 && names.has(word)) return true
    if (!multiTerm) return false
    if (/^\d{1,2}$/.test(word)) return true
    const isAcronym = /^[A-Z]{2}$/.test(word) || (/^[a-z]{2}$/.test(word) && !SHORT_FUNCTION_WORDS.has(word))
    if (!isAcronym || word.toLowerCase() === location?.toLowerCase()) return false
    if (!SHORT_FUNCTION_WORDS.has(word.toLowerCase())) return true
    return comparison && acronymShort.length >= 2
  })
  const mandatory = short.filter(word => !rankedShort.includes(word))
  return { matchTerms: distinct.slice(0, MAX_MATCH_TERMS), shortTerms: mandatory, rankedShort }
}

// In a ranked query, English function words must not become mandatory
// substring matches. For example, "be" in "can receipts be submitted" can
// otherwise exclude the actual policy while matching an unrelated "number".
// Preserve uppercase identifiers, numbers, CJK, and pure short-token queries.
function isShortFunctionWord(word: string): boolean {
  // Sentence case is common at the start of questions. Keep codes like IT.
  return SHORT_FUNCTION_WORDS.has(word) || (/^[A-Z][a-z]$/.test(word) && SHORT_FUNCTION_WORDS.has(word.toLowerCase()))
}

const SHORT_FUNCTION_WORDS = new Set([
  'a', 'an', 'am', 'as', 'at', 'be', 'by', 'do', 'go', 'if', 'in', 'is', 'it',
  'he', 'me', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'uh', 'um', 'up', 'us', 'we',
])

// The substring lane is OR-based. Searching for "please" or "you" there
// can fill all six places even when the topic itself has no matches.
// Keep bare titles, acronyms and all-filler queries intact.
function queryTerms(query: string, words: string[], short: string[]): string[] {
  if (!/\?|\b(?:please|could|can|tell|how|where|when|why|what|which|who)\b/i.test(query)) return words
  const content = words.filter(word => !QUESTION_WORDS.has(word.toLowerCase()) || /^[A-Z]+$/.test(word))
  if (!content.length && short.length) return []
  return content.some(word => /\p{L}/u.test(word)) ? content : words
}

function wordTerms(terms: string[]): string[] {
  return [...new Set(terms.map(t => t.toLowerCase()))]
    .filter(t => !QUESTION_WORDS.has(t) && !UNSEGMENTED_SCRIPT.test(t) && !/[.:/-]/.test(t) && /\p{L}/u.test(t))
}

const UNSEGMENTED_SCRIPT = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u

export type LexicalRow = ChunkRow & { fts_score: number; word_score?: number; rare_terms?: string }

/** Compute focus eligibility once for both the SQLite shortlist and the
 * final co-occurrence filter. Timing and title boosts can still rank rows
 * when an identifier requires both FTS indexes to participate. */
export function compileTerms(query: string, filter?: RetrievalDocumentFilter) {
  const { matchTerms, shortTerms, rankedShort } = lexicalTerms(query)
  const terms = [...new Set([...wordTerms(matchTerms), ...rankedShort.map(word => word.toLowerCase())])].slice(0, MAX_MATCH_TERMS)
  const requestedFocus = !!filter?.focus
  const focus = requestedFocus && !shortTerms.length && !rankedShort.length
    && matchTerms.every(t => /^\p{L}+$/u.test(t) && !UNSEGMENTED_SCRIPT.test(t))
  const timing = filter?.timing || asksForTime(query)
  return { query, matchTerms, shortTerms, rankedShort, terms, focus, requestedFocus, timing }
}

export function rankRows(
  rows: LexicalRow[], total: number, limit: number, compiled: ReturnType<typeof compileTerms>,
): LaneResult {
  const { terms, query, focus, requestedFocus, timing } = compiled
  const rare = new Set(rows[0]?.rare_terms?.split(' ') ?? [])
  const keywords = new Set(terms)
  const boosts = new Set(compiled.rankedShort.map(term => term.toLowerCase()).filter(term => keywords.has(term)))
  const clues = new Map<ChunkRow, number>()
  const datedEvent = datedEventMatcher(keywords, timing)
  const namedSubject = namedSubjectMatcher(query, keywords)
  if (boosts.size || datedEvent || namedSubject || (rare.size && (timing || keywords.size > 1 || requestedFocus))) {
    for (const row of rows) {
      if (row.word_score == null) continue
      let proximity = nearbyEvidence(row.text, rare, keywords, timing)
      const heading = row.context?.toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu)
      const subject = heading?.some(term => rare.has(term))
      // Prefer a named article's introduction to incidental mentions in
      // relatives' biographies. Ignore filename disambiguators and IDs.
      if (requestedFocus && row.context && subject) {
        const name = row.context.split(' > ', 1)[0]!.toLowerCase()
          .replace(/\.[a-z0-9]{1,8}$/, '').replace(/\s+[—–-]\s+\d+$/, '')
        const parts = name.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []
        if (parts.length && parts.every(term => keywords.has(term)) && (parts.length > 1 || keywords.size === 1)) {
          const intro = row.idx <= 2 && row.text.trim().length > 70
          proximity = Math.max(proximity, intro ? 5 : 2)
        }
      }
      if (proximity) clues.set(row, proximity)
      // These tie-breakers change order only. Do not let them exclude a
      // prerequisite from another document in the focused search below.
      const relevance = Math.max(proximity, datedEvent?.(row.text) ? 3 : 0)
      // Frequent short tokens contribute almost no BM25 weight. Reward
      // complete tokens once per passage, without excluding sibling facts
      // or allowing a table of repeated numbers to dominate the result.
      if (boosts.size) {
        const searchBody = (row.context ? row.context + '\n' + row.text : row.text).toLowerCase()
        const found = new Set(extractFtsTokens(searchBody).filter(term => keywords.has(term)))
        let short = 0
        for (const word of found) if (boosts.has(word)) short++
        const supporting = found.size - short
        row.word_score -= 4.6 * Math.min(2, supporting) * Math.min(2, short)
      }
      row.word_score -= 4.6 * (2 * relevance + (subject ? 1 : 0) + (namedSubject?.(row.text) ? 2 : 0))
      row.fts_score = Math.min(row.fts_score, 1.5 * row.word_score)
    }
    rows.sort((a, b) => a.fts_score - b.fts_score)
  }
  // Filter on co-occurrence before scores saturate. A normalized BM25 of
  // .98 versus .97 can hide a twofold difference in underlying evidence.
  // Keep weaker linked facts, but do not fill vacant slots with incidental
  // name matches. Preserve explicitly constrained codes and mixed scripts.
  const useFocus = focus && total >= 50_000
  const strongest = useFocus ? Math.max(0, ...clues.values()) : 0
  const candidates = strongest > 0 ? rows.filter(row => {
    const score = clues.get(row) ?? 0
    // A full date for a different event must not exclude a direct match
    // that only gives a year, or a prerequisite without a date.
    return score * 2 >= strongest || (score > 0 && timing && nearbyEvidence(row.text, rare, keywords, false) > 0)
  }) : useFocus && keywords.size === 1 && rare.size ? rows.filter(row => row.word_score != null) : rows
  const hits: LaneHit[] = candidates.slice(0, limit).map(row => ({ ...rowToChunk(row), score: normalizeBm25(-row.fts_score),
    ...(row.word_score != null && { wordScore: -row.word_score }) }))
  const focused = strongest > 0 || (useFocus && keywords.size === 1 && rare.size && hits.length >= limit)
  return { total, hits, ...(focused && { focused: true }) }
}
