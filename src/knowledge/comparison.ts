import { containsStrictIdentifier, extractStrictIdentifiers } from './identifier.js'
import { compileLexicalQuery, isShortCode } from './lexical-query.js'
import type { SearchHit } from './types.js'

interface Candidate {
  id: string
  text: string
  context?: string
  score: number
}

const PRODUCT_VERSION_RE = /\b([a-z][a-z0-9_-]{1,})\s+(v\d+(?:\.\d+)*)\b/gi
const NON_PRODUCT_WORDS = /^(?:compare|versus|between|and|or|the|version|with|for|of|in|on|to|vs|from|than|both|all|is|as|at|by|be|if|an|do|it|no|so|up|we|he|me|my|us|am)$/i
const MAX_COMPARISON_SUBJECTS = 16

// A short "A vs B" lookup often also finds headings for "A vs C".
// Remove an explicitly competing pair only when the remaining passages
// already cover both sides. Keep shared facts and the only available lead.
const LABEL_PAIR = /^\s*(?:compare\s+)?([a-z]{2,5})\s+(?:vs\.?|versus)\s+([a-z]{2,5})\b/i

export function focusLabelPair(query: string, hits: SearchHit[]): SearchHit[] {
  const pair = LABEL_PAIR.exec(query)
  if (!pair || !/^[?.!\s]*$/.test(query.slice(pair[0].length))) return hits
  const left = pair[1].toLowerCase(), right = pair[2].toLowerCase()
  if (left === right) return hits
  let hasLeft = false, hasRight = false
  const focused = hits.filter(hit => {
    const labels: string[] = (hit.text + '\n' + (hit.heading ?? '') + '\n' + hit.documentTitle)
      .toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []
    const a = labels.includes(left), b = labels.includes(right)
    if (a !== b) {
      const title = LABEL_PAIR.exec(hit.text)
      const shared = a ? left : right
      if (title && (title[1].toLowerCase() === shared || title[2].toLowerCase() === shared)) return false
    }
    hasLeft ||= a
    hasRight ||= b
    return true
  })
  return hasLeft && hasRight ? focused : hits
}

export function comparisonSubjects(query: string) {
  const hanComparison = /分别|各自|对比|比较|不同之处|区别|差异|各是多少/u.test(query)
  const explicitCue = hanComparison || /\b(?:compare|versus|between|vs)\b/i.test(query)
  // Extract (product, version) pairs directly so shared versions like
  // "Atlas v2, Hermes v2 and Zephyr v3" and mixed widths like
  // "Atlas v2 and Hermes v10" keep every requested subject distinct.
  const facets: Array<{ text: string; matches: (body: string) => boolean }> = []
  const seen = new Set<string>()
  const pairedTokens = new Set<string>()
  for (const [, name, version] of query.matchAll(PRODUCT_VERSION_RE)) {
    if (NON_PRODUCT_WORDS.test(name)) continue
    const key = `${name.toLowerCase()} ${version.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    pairedTokens.add(name.toLowerCase())
    pairedTokens.add(version.toLowerCase())
    facets.push({
      text: `${name} ${version}`,
      matches: (body: string) => containsStrictIdentifier(body, { value: version, kind: 'compound' })
        && containsStrictIdentifier(body, { value: name, kind: 'compound' }),
    })
  }
  const shortCodes = compileLexicalQuery(query).short.filter(isShortCode)
  const strictIds = extractStrictIdentifiers(query)
  const unpairedShort = shortCodes.filter(code => !pairedTokens.has(code.toLowerCase()))
  const unpairedStrict = strictIds.filter(id => !pairedTokens.has(id.value.toLowerCase()))

  // Combine product+version pairs with any remaining short codes or (when
  // paired/explicit comparison is active) longer model/version identifiers
  // such as M10 alongside M1, without truncating 4-way comparisons at 3.
  if (facets.length + unpairedShort.length >= 2 || (explicitCue && facets.length + unpairedShort.length + unpairedStrict.length >= 2)) {
    for (const value of unpairedShort) {
      const key = value.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      facets.push({
        text: value,
        matches: (body: string) => containsStrictIdentifier(body, { value, kind: 'compound' }),
      })
    }
    if (explicitCue || unpairedShort.length > 0) {
      for (const code of unpairedStrict) {
        const key = code.value.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        facets.push({
          text: code.value,
          matches: (body: string) => containsStrictIdentifier(body, code),
        })
      }
    }
    if (facets.length >= 2) return facets.slice(0, MAX_COMPARISON_SUBJECTS)
  }
  if (!hanComparison) return []
  if (strictIds.length >= 2) return strictIds.slice(0, MAX_COMPARISON_SUBJECTS).map(code => ({
    text: code.value,
    matches: (text: string) => containsStrictIdentifier(text, code),
  }))
  // Split just one explicit coordination. Do not reinterpret all punctuation
  // in a long prompt as new searches or send derived queries to a provider.
  for (const clause of query.split(/[，。！？,;；\n]/u)) {
    const parts = clause.replace(/^.*?(?:对比|比较)/u, '').split(/分别|各自|有何|有什么/u)[0]
      .split(/以及|和|与|、/u).map(part => part.trim()).filter(Boolean)
    if (parts.length < 2 || parts.length > 6) continue
    const hanFacets = parts.map(text => {
      const { pairs } = compileLexicalQuery(text)
      if (pairs.length < 2 || text.length > 48) return
      return {
        text,
        matches: (body: string) => {
          let count = 0
          for (const pair of pairs) if (body.includes(pair)) count++
          return count >= Math.max(2, Math.ceil(pairs.length / 2))
        },
      }
    })
    if (hanFacets.every(facet => facet !== undefined)) return hanFacets
  }
  return []
}

/** Cover independent subjects in an explicit comparison. Keep the best
 * original hit. Give the strongest supporting hit per missing subject a
 * position before repetitive siblings, retaining a monotone lexical score. */
export function coverComparison<T extends Candidate>(
  query: string, hits: T[], limit: number, lookup?: (subject: string) => T[],
): T[] {
  if (limit < 2) return hits
  const facets = comparisonSubjects(query)
  if (facets.length < 2) return hits
  const selected = new Map<string, T>()
  if (hits.length) selected.set(hits[0].id, hits[0])
  for (const facet of facets) {
    const matches = (hit: T) => facet.matches(hit.context ? hit.context + '\n' + hit.text : hit.text)
    if ([...selected.values()].some(matches)) continue
    const hit = hits.find(matches) ?? lookup?.(facet.text).find(matches)
    if (hit) selected.set(hit.id, hit)
    if (selected.size >= limit) break
  }
  if (!selected.size) return hits
  const remaining = hits.filter(hit => !selected.has(hit.id))
  const winners = [...selected.values()]
  const high = winners[0].score
  const low = Math.min(high, remaining[0]?.score ?? 0)
  return [...winners.map((hit, i) => i ? { ...hit, score: high - (high - low) * i / winners.length } : hit),
    ...remaining].slice(0, limit)
}
