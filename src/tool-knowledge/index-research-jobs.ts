import { createHash, randomBytes } from 'node:crypto'
import type { KnowledgeService } from '../knowledge/index.js'
import type { SessionUser } from '../knowledge/auth/session.js'
import type { ResearchJournal, ResearchJournalEntry, ResearchOutcome } from '../knowledge/research-journal.js'
import { Capacity, untilAbort } from '../knowledge/shared-work.js'
import type { Channel } from './index-channel.js'
import { researchJournalPayload, researchProgress, type ResearchJournalPayload, type ResearchProgress } from './research-checkpoint.js'
import { notConfirmed } from './research-credit.js'
import { runResearch, type Decide, type ResearchReport } from './research.js'
import { ResearchScheduler } from './research-scheduler.js'
import { researchRead, ResearchReadTimeout } from './research-read.js'

const expired = (entry: ResearchJournalEntry) => entry.deadline > 0 && Date.now() >= entry.deadline
const stopped = 'Research was cancelled. No credit was used.'
const unavailable = (reason: string): ResearchReport =>
  ({ status: 'unavailable', plan: [], steps: [], findings: [], gaps: [reason] })

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function elapsed(entry: ResearchJournalEntry, now: number) {
  return entry.startedAt == null ? {} : { elapsedMs: Math.max(0, now - entry.startedAt) }
}

function withheld(entry: ResearchJournalEntry, reason: string) {
  return { ...unavailable(reason), usageRecorded: Boolean(entry.credited), ...elapsed(entry, entry.updatedAt) }
}

export interface DurableReader {
  readonly user: {
    readonly id: string
    readonly kind?: string
    readonly directory?: { readonly userSid?: string }
  }
  readonly signal: AbortSignal
}

export interface DurableResearchInput {
  readonly session: string
  readonly turnId: string
  readonly question: string
  readonly baseIds?: string[]
  readonly maxSteps?: number
  readonly after?: number
  readonly activity?: boolean
  readonly allowedBases: string[]
  readonly reader: DurableReader
  readonly markRunning: () => void
}

interface Active {
  readonly cancel: AbortController
  readonly stopId: string
  readonly session: string
  changed: AbortController
  activity?: { preview: string }
  done?: Promise<void>
  failed?: boolean
}

export class IndexResearchJobs {
  private readonly pending = new Set<string>()
  private readonly active = new Map<string, Active>()
  private readonly slots = new Capacity(16, 0, () => new Error('Research at capacity.'))
  private readonly planner = new ResearchScheduler()

  constructor(private readonly service: KnowledgeService) {}

  private key(turn: string, { user }: DurableReader): string {
    return hash(['index-research-v1', turn, user.kind ?? 'local', user.directory?.userSid ?? user.id])
  }

  canResume(id: string, turn: string, reader: DurableReader): boolean {
    return this.key(turn, reader) === id && this.service.researchJournal?.researchJob(id)?.owner === reader.user.id
  }

  // Only the digest is retained. A Stop during a restart must also close
  // a dormant checkpoint before a later attachment can spend a credit.
  async cancel(session: string, stopId: string): Promise<'stopped' | 'finished' | 'unknown'> {
    const journal = this.service.researchJournal
    const entry = journal?.researchByStop(hash([session, stopId]))
    if (!journal || !entry) return 'unknown'
    const active = this.active.get(entry.id)
    if (active) {
      active.cancel.abort()
      await active.done
    } else if (!entry.finished) {
      const saved = this.read(entry)
      if (!saved) return 'unknown'
      const now = Date.now()
      saved.report = { ...unavailable(stopped), ...elapsed(entry, now) }
      journal.saveResearchJob(entry.id, JSON.stringify(saved), now, 'cancelled', saved.checkpoint?.step)
    }
    const row = journal.researchJob(entry.id)
    if (!row?.finished) return 'unknown'
    return this.read(row)?.report?.gaps[0] === stopped ? 'stopped' : 'finished'
  }

  async handle(connection: Channel, input: DurableResearchInput, signal: AbortSignal, check: () => void, decide: Decide): Promise<void> {
    const journal = this.service.researchJournal
    if (!journal) {
      connection.send({ kind: 'storage-required' })
      return
    }
    const { user } = input.reader
    const id = this.key(input.turnId, input.reader)
    const stopId = this.active.get(id)?.stopId ?? randomBytes(32).toString('hex')
    const stopDigest = hash([input.session, stopId])
    const fingerprint = hash([input.question, input.maxSteps ?? 16, input.baseIds ? [...new Set(input.baseIds)].sort() : null])
    journal.pruneResearchJobs(Date.now())
    let entry = journal.researchJob(id)
    if (!entry) {
      if (!input.allowedBases.length) {
        connection.send({ kind: 'disabled' })
        return
      }
      if (this.pending.has(id)) {
        connection.send({ kind: 'duplicate' })
        return
      }
      this.pending.add(id)
      try {
        input.markRunning()
        connection.send({ kind: 'approve', harness: false, durable: true, stopId, jobId: id })
        const approval = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(185_000)]))
        check()
        if (approval.kind !== 'confirm' && approval.kind !== 'decline') return
        const now = Date.now()
        const payload: ResearchJournalPayload = { version: 1, bases: input.allowedBases, events: [] }
        // Persist a declined turn as terminal in the initial insert. It must
        // never appear runnable after a process interruption.
        if (approval.kind === 'decline') payload.report = unavailable(notConfirmed)
        if (!journal.admitResearchJob({ id, owner: user.id, fingerprint, deadline: 0, stopDigest }, JSON.stringify(payload), now, approval.kind)) {
          throw new Error('Research approval was already accepted.')
        }
        if (approval.kind === 'decline') {
          connection.send({ kind: 'result', value: payload.report })
          return
        }
        entry = journal.researchJob(id)!
      } finally {
        this.pending.delete(id)
      }
    } else {
      if (entry.owner !== user.id || entry.fingerprint !== fingerprint) {
        connection.send({ kind: 'conflict' })
        return
      }
      if (!entry.finished && entry.stopDigest !== stopDigest) journal.bindResearchStop(entry.id, stopDigest)
      connection.send({ kind: 'attached', durable: true, stopId, jobId: id })
    }
    check()
    const saved = this.read(entry)
    if (!saved) {
      connection.send({ kind: 'result', value: withheld(entry, 'The saved research timeline is unavailable. Start a new question.') })
      return
    }
    if (!entry.finished) {
      input.markRunning()
      if (!this.active.has(id)) this.start(journal, entry, input, saved, decide, stopId)
    }
    await this.subscribe(journal, entry, connection, input, check, signal)
  }

  private read(entry: ResearchJournalEntry): ResearchJournalPayload | undefined {
    try {
      const data = researchJournalPayload.safeParse(JSON.parse(entry.payload))
      return data.success ? data.data : undefined
    } catch {
      return undefined
    }
  }

  private start(
    journal: ResearchJournal,
    entry: ResearchJournalEntry,
    input: DurableResearchInput,
    payload: ResearchJournalPayload,
    decide: Decide,
    stopId: string,
  ): void {
    const active: Active = { session: input.session, stopId, cancel: new AbortController(), changed: new AbortController() }
    this.active.set(entry.id, active)
    const changed = () => {
      active.changed.abort()
      active.changed = new AbortController()
    }
    const save = (finish?: ResearchOutcome) => {
      const now = Date.now()
      if (finish && payload.report) Object.assign(payload.report, elapsed(entry, now))
      const validated = researchJournalPayload.parse(payload)
      if (!journal.saveResearchJob(entry.id, JSON.stringify(validated), now, finish, validated.checkpoint?.step)) {
        throw new Error('Research checkpoint is no longer active.')
      }
      changed()
    }
    const run = async () => {
      const signal = AbortSignal.any([this.service.serviceSignal, input.reader.signal, active.cancel.signal])
      const release = await this.slots.acquire(1, signal)
      try {
        if (expired(entry)) {
          payload.report = unavailable('The approved research deadline expired.')
          payload.events = []
          payload.checkpoint = undefined
          save('unavailable')
          return
        }
        // Do not silently narrow a previously approved selection. Otherwise
        // delivery can reject a report that has already consumed a credit.
        await researchRead(signal, activeSignal => this.requireSelection(input, payload.bases, activeSignal))
        const pending: ResearchProgress[] = []
        if (!payload.events.length) pending.push({ preview: 'Planning on the indexing server…' })
        let recheck: (() => Promise<void>) | undefined
        const report = await runResearch(this.service, {
          question: input.question,
          baseIds: payload.bases,
          maxSteps: input.maxSteps,
          agentId: input.session,
          placement: 'indexer',
          reader: input.reader.user as SessionUser,
          signal,
          retainDeliveryCheck: verify => { recheck = verify },
          schedule: (stepSignal, call, authorize) => this.planner.request(
            stepSignal,
            call,
            sample => {
              try { journal.recordResearchCall(entry.id, sample) } catch { /* best-effort telemetry */ }
            },
            authorize,
          ),
          activity: preview => {
            active.activity = { preview }
            changed()
          },
          progress: (preview, step) => {
            active.activity = undefined
            pending.push(researchProgress.parse({ preview, step }))
            // Let the subscriber see the current operation before the slow
            // search/model call. Never publish new evidence until its source
            // stamps and ranges are part of the same saved checkpoint.
            if (!step && payload.checkpoint && !pending.some(event => event.step?.passages.length)) {
              payload.events.push(...pending.splice(0))
              save()
            }
          },
          checkpoint: {
            deadline: entry.deadline,
            state: payload.checkpoint,
            save: checkpoint => {
              payload.checkpoint = checkpoint
              payload.events.push(...pending.splice(0))
              save()
            },
          },
        }, decide)
        if (report.status === 'complete') {
          await researchRead(signal, activeSignal => this.requireSelection(input, payload.bases, activeSignal))
        }
        await recheck?.()
        if (expired(entry)) throw new Error('Research deadline expired.')
        signal.throwIfAborted()
        payload.events.push(...pending)
        payload.report = report.status === 'complete' ? { ...report, usageRecorded: true } : report
        save(report.status)
      } finally {
        release()
      }
    }
    active.done = run().catch(error => {
      // Process shutdown leaves the last committed step available to the
      // same freshly authenticated reader. Logout, denial and Stop close it.
      if (this.service.serviceSignal.aborted) return
      if (!active.cancel.signal.aborted) {
        payload.events = []
        payload.checkpoint = undefined
      }
      payload.report = unavailable(active.cancel.signal.aborted
        ? stopped
        : expired(entry)
          ? 'The approved research deadline expired.'
          : error instanceof ResearchReadTimeout
            ? error.message
            : 'Research stopped before it could finish. Continue with ordinary knowledge search.')
      try {
        save(active.cancel.signal.aborted ? 'cancelled' : 'unavailable')
      } catch {
        active.failed = true
      }
    }).finally(() => {
      this.active.delete(entry.id)
      changed()
    })
  }

  private async subscribe(
    journal: ResearchJournal,
    entry: ResearchJournalEntry,
    connection: Channel,
    input: DurableResearchInput,
    check: () => void,
    signal: AbortSignal,
  ): Promise<void> {
    let cursor = input.after ?? 0
    let previous: Active['activity']
    // Closing the channel only removes this subscriber. Stop is explicit.
    const commands = new AbortController()
    void untilAbort(connection.read(), AbortSignal.any([signal, commands.signal])).then(frame => {
      if (frame.kind === 'cancel') {
        check()
        this.active.get(entry.id)?.cancel.abort()
      }
    }).catch(() => undefined)
    try {
      for (;;) {
        check()
        const active = this.active.get(entry.id)
        const updated = active?.changed.signal
        if (active?.failed) throw new Error('Research checkpoint could not be saved.')
        const row = journal.researchJob(entry.id)
        const payload = row && this.read(row)
        if (!payload) {
          connection.send({ kind: 'result', value: unavailable('The saved research timeline is unavailable.') })
          return
        }
        if (cursor > payload.events.length && !row.finished) throw new Error('Research event cursor is invalid.')
        if (payload.events.length > cursor || payload.report) {
          if (!await this.canReplay(input, payload, signal)) {
            connection.send({ kind: 'result', value: withheld(row, 'Saved research source access changed.') })
            return
          }
          check()
          for (const event of payload.events.slice(cursor)) {
            connection.send({ kind: 'progress', seq: ++cursor, ...event })
          }
          if (payload.report) {
            connection.send({ kind: 'result', value: payload.report })
            return
          }
        }
        if (input.activity && active?.activity && active.activity !== previous) {
          previous = active.activity
          connection.send({ kind: 'activity', preview: previous.preview })
        }
        if (!updated) throw new Error('Research execution is unavailable.')
        if (!updated.aborted) {
          await untilAbort(new Promise<void>(resolve => updated.addEventListener('abort', () => resolve(), { once: true })), signal)
        }
      }
    } finally {
      commands.abort()
    }
  }

  private async requireSelection(input: DurableResearchInput, bases: readonly string[], signal: AbortSignal): Promise<void> {
    if (!this.service.isEnabled()) throw new Error('Knowledge is disabled.')
    const enabled = this.service.resolveInvocationScope([...bases]).enabled
    if (enabled.length !== bases.length || !bases.every(id => this.service.baseEligibleForReaderTools(id))) {
      throw new Error('Selected knowledge bases changed.')
    }
    for (const id of bases) {
      if (!await this.service.canAccessBase(input.reader.user as SessionUser, id, signal, true)) {
        throw new Error('Selected knowledge base access changed.')
      }
    }
  }

  private async canReplay(input: DurableResearchInput, payload: ResearchJournalPayload, signal: AbortSignal): Promise<boolean> {
    const sources = payload.checkpoint?.sources ?? []
    if (!sources.length) return true
    const enabled = this.service.resolveInvocationScope(payload.bases).enabled
    if (!this.service.isEnabled() || enabled.length !== payload.bases.length) return false
    const omitted = this.service.omittedFor(input.session)
    const ids = [...new Set(sources.map(source => source.documentId))]
    const allowed = await researchRead(signal, activeSignal => this.service.filterDocumentIds(input.reader.user as SessionUser, ids, activeSignal, true))
    return sources.every(source => allowed.has(source.documentId)
      && !omitted.has(source.chunkId)
      && this.service.researchEvidenceStamp(source.documentId) === source.stamp
      && this.service.chunkAtIndex(source.documentId, source.index)?.id === source.chunkId)
  }
}
