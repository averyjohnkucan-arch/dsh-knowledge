import { directoryCounts } from './directory-scan.js'
import type { ImportQuota } from './index.js'
import type { ProcessingGate } from './processing-gate.js'
import { nextPublicationTime } from './publication.js'
import { NotFoundError } from './service-errors.js'
import type { Store } from './store.js'
import type { AuthMode, DirectoryScanProgress, DirectorySyncItem, DirectorySyncResult,
  DirectorySyncRun, KnowledgeDocument, ReindexDocumentResult } from './types.js'

export type DirectoryScanPurpose = 'manual' | 'scheduled' | 'rebuild'

export interface DirectoryScan {
  readonly runId: string
  readonly items: DirectorySyncItem[]
  readonly result: Promise<ReindexDocumentResult>
}

interface DirectoryHost {
  store(): Store
  authMode(): AuthMode
  beginStorageQuota(payer: string): Promise<ImportQuota | undefined>
  performDirectorySync(root: KnowledgeDocument, path: string, mode: 'created' | 'synced' | 'rebound',
    items: DirectorySyncItem[], importedBy: string | undefined, quota: ImportQuota | undefined,
    purpose: DirectoryScanPurpose): Promise<DirectorySyncResult>
  publish(baseId: string, write: () => Promise<void>): Promise<void>
  touchBase(baseId: string): Promise<void>
  diagnostic(message: string): string
  warn(message: string): void
}

/** Serialize mutations per library. A scheduled scan and a manual rescan
 * of the same source share a single result and one progress record. */
export class DirectoryCoordinator {
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly scans = new Map<string, DirectoryScan>()

  constructor(private readonly gate: ProcessingGate, private readonly signal: AbortSignal,
    private readonly host: DirectoryHost) {}

  pending() { return this.chains.values() }
  busy(baseId: string) { return this.chains.has(baseId) }
  active(sourceId: string) { return this.scans.get(sourceId) }

  /** Separate from the short metadata write lock: a scan itself performs writes. */
  lock<T>(baseId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(baseId) ?? Promise.resolve()
    const execute = (): Promise<T> => {
      if (this.signal.aborted) throw new Error('knowledge service is stopping')
      return this.gate.withDirectory(baseId, task)
    }
    const run = previous.then(execute, execute)
    this.chains.set(baseId, run)
    const cleanup = (): void => { if (this.chains.get(baseId) === run) this.chains.delete(baseId) }
    void run.then(cleanup, cleanup)
    return run
  }

  /** Reindexing a tracked directory is the same operation as re-importing its
   * source: one source identity, one diff engine, and one truthful result. */
  rescan(document: KnowledgeDocument, runId: string = crypto.randomUUID(), rebuildTree = false, scheduleCurrent?: () => boolean): DirectoryScan {
    const pending = this.scans.get(document.id)
    if (pending !== undefined) return pending
    const items: DirectorySyncItem[] = []
    const result = this.lock(document.baseId, async () => {
      const source = this.host.store().getDocument(document.id)
      if (source === undefined) throw new NotFoundError('directory source no longer exists')
      // The timer could have fired before a pause or a queued settings edit.
      // Validate its exact generation under the same lock as the approved interval.
      if (scheduleCurrent && (!scheduleCurrent() || !source.syncIntervalMinutes
        || (this.host.authMode() !== 'none' && !source.syncApproved))) return source
      // New files discovered by a rescan keep the source root's importer so a
      // scheduled tree sync cannot move their storage back to the owner row.
      const sync = await this.sync(source, source.sourcePath!, 'synced', items, runId,
        source.directorySyncUserId ?? source.importedBy, undefined,
        scheduleCurrent ? 'scheduled' : rebuildTree ? 'rebuild' : 'manual')
      const current = this.host.store().getDocument(source.id) ?? source
      return { ...current, sync }
    })
    const scan = { runId, items, result }
    this.scans.set(document.id, scan)
    const clear = (): void => { this.scans.delete(document.id) }
    void result.then(clear, clear)
    return scan
  }

  progress(doc: KnowledgeDocument): DirectoryScanProgress | undefined {
    const scan = this.scans.get(doc.id)
    if (scan === undefined) return undefined
    return { runId: scan.runId, sourceId: doc.id, title: doc.title, processed: scan.items.length, lastPath: scan.items.at(-1)?.relativePath }
  }

  async sync(
    root: KnowledgeDocument,
    sourcePath: string,
    mode: 'created' | 'synced' | 'rebound',
    items: DirectorySyncItem[] = [],
    runId?: string,
    importedBy?: string,
    quota?: ImportQuota,
    purpose: DirectoryScanPurpose = 'manual',
  ): Promise<DirectorySyncResult> {
    const startedAt = Date.now()
    // The timestamp and history describe one scan. Publish them together so
    // pause cannot acknowledge a half-recorded scan or a pending failure.
    const record = (run: DirectorySyncRun): Promise<void> => this.host.publish(root.baseId, async () => {
        const store = this.host.store()
        const current = store.getDocument(root.id)
        if (!current) return
        const completed = run.status !== 'failed'
        await store.putDocument({
          ...current,
          ...(completed ? { updatedAt: nextPublicationTime(current.updatedAt) } : {}),
          lastDirectorySync: { ...run, ...(runId === undefined ? {} : { runId }) },
        })
        if (completed) await this.host.touchBase(root.baseId)
      })
    try {
      // A manual tree import and the scheduled resync share this entry point.
      // Seed one actual-storage reservation per pass; an existing guard from a
      // flat directory job is reused so the whole job has one running total.
      // A folder created in the panel can be bound later with no importer.
      // New children must use the same storage ceiling as updated children.
      const payer = importedBy || root.directorySyncUserId || root.importedBy
        || this.host.store().getBase(root.baseId)?.config?.ownerId || 'public'
      const jobQuota = quota ?? await this.host.beginStorageQuota(payer)
      const result = await this.host.performDirectorySync(root, sourcePath, mode, items, importedBy, jobQuota, purpose)
      const { items: _items, sourceId: _sourceId, ...summary } = result
      const firstFailure = result.items.find(item => item.action === 'failed')
      await record({ ...summary, startedAt, finishedAt: Date.now(),
        ...(firstFailure !== undefined ? { error: this.host.diagnostic(`${firstFailure.relativePath}: ${firstFailure.error?.message ?? 'sync failed'}`) } : {}) })
      return result
    } catch (error) {
      const counts = directoryCounts(items)
      counts.failed++ // The scan itself failed in addition to any per-item failures.
      await record({ startedAt, finishedAt: Date.now(), status: 'failed', ...counts,
        error: this.host.diagnostic(error instanceof Error ? error.message : String(error)) }).catch(writeError => {
        this.host.warn(`knowledge: could not record directory sync failure: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
      })
      throw error
    }
  }
}
