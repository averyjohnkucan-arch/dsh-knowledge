import { expect, it } from 'vitest'
import { readerSearchPolicy } from '../src/tool-knowledge/reader-policy.js'
import { searchDiagnostics, searchNotices } from '../src/tool-knowledge/render.js'

const base = {
  query: 'q', mode: 'hybrid' as const, total: 1, tookMs: 1,
  hits: [], scoreKind: 'hybrid',
}

it('uses one local-only rerank policy for every reader search path', () => {
  expect(readerSearchPolicy({ id: 'u' })).toEqual({ freshPermissions: true, rerank: 'local-only' })
  expect(readerSearchPolicy(undefined)).toEqual({})
})

it('does not call a deliberately skipped rerank an availability failure', () => {
  const value = { ...base, rerank: { status: 'skipped' as const } }
  const health = searchDiagnostics(value as never)
  expect(health.rerankSkipped).toBe(true)
  expect(health.rerankDegraded).toBe(false)
  expect(health.unavailable).toBe(false)
  expect(health.failedLanes).toEqual([])
  expect(searchNotices(value as never).warning).toContain('Rerank skipped')
  expect(searchNotices(value as never).warning).not.toContain('Retrieval issue')
})

it('still reports degraded rerank, failed lanes and partial coverage', () => {
  const degraded = { ...base, rerank: { status: 'degraded' as const, error: { code: 'timeout', message: 'slow' } } }
  expect(searchDiagnostics(degraded as never).rerankDegraded).toBe(true)
  const failed = { ...base, retrieval: {
    requestedMode: 'hybrid', effectiveMode: 'lexical',
    lexical: { attempted: true, succeeded: false, returnedCount: 0, errorCode: 'query_failed' },
    vector: { attempted: false, succeeded: false, returnedCount: 0 },
  } }
  expect(searchDiagnostics(failed as never).failedLanes).toEqual(['lexical'])
  expect(searchDiagnostics(failed as never).unavailable).toBe(true)
  const partial = { ...base, retrieval: {
    requestedMode: 'hybrid', effectiveMode: 'hybrid',
    lexical: { attempted: true, succeeded: true, returnedCount: 2 },
    vector: { attempted: true, succeeded: true, returnedCount: 2, errorCode: 'embedding_unconfigured' },
  } }
  expect(searchDiagnostics(partial as never).partialLanes).toEqual(['vector'])
  expect(searchNotices(partial as never).warning).toContain('partial coverage')
})
