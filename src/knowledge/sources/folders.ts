/**
 * External folder sources: scan the configured root, ingest new/changed files,
 * remove documents whose files disappeared, and report per-file results.
 * Symlinks are not followed; hidden VCS/tooling directories are skipped.
 * @module dsh-knowledge/knowledge/sources/folders
 */

import { lstat, readdir, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { isSupported } from '../parse.js'
import type { Ingestor } from '../ingest.js'
import type { Store } from '../store.js'

const SKIP_DIRS = new Set(['.git', '.svn', '.hg', 'node_modules', '__pycache__', '.venv', 'venv', '.cache'])
const MAX_FILES = 100_000

export interface FolderSyncReport {
  created: number
  updated: number
  unchanged: number
  deleted: number
  failed: number
  items: Array<{ path: string; action: 'created' | 'updated' | 'unchanged' | 'deleted' | 'failed'; error?: string }>
}

export class FolderSource {
  constructor(
    private readonly store: Store,
    private readonly ingestor: Ingestor,
  ) {}

  async scan(root: string): Promise<Array<{ absPath: string; relPath: string; size: number; mtime: number }>> {
    const resolved = await realpath(root)
    const files: Array<{ absPath: string; relPath: string; size: number; mtime: number }> = []
    const walk = async (directory: string): Promise<void> => {
      if (files.length >= MAX_FILES) return
      let entries: import('node:fs').Dirent[]
      try {
        entries = await readdir(directory, { withFileTypes: true }) as import('node:fs').Dirent[]
      } catch {
        return
      }
      for (const entry of entries) {
        if (files.length >= MAX_FILES) return
        const absPath = join(directory, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          await walk(absPath)
          continue
        }
        if (!entry.isFile() || !isSupported(entry.name)) continue
        try {
          const info = await lstat(absPath)
          files.push({
            absPath,
            relPath: relative(resolved, absPath).split(sep).join('/'),
            size: info.size,
            mtime: Math.floor(info.mtimeMs),
          })
        } catch {
          // A file removed mid-scan is simply absent from this pass.
        }
      }
    }
    await walk(resolved)
    return files
  }

  async sync(baseId: string, root: string): Promise<FolderSyncReport> {
    const report: FolderSyncReport = { created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0, items: [] }
    const files = await this.scan(root)
    const seen = new Set<string>()
    const existing = new Map(this.store.listDocuments(baseId).map(doc => [doc.relPath, doc]))

    for (const file of files) {
      seen.add(file.relPath)
      const current = existing.get(file.relPath)
      if (current && current.status === 'ready' && current.size === file.size && Math.abs(current.mtime - file.mtime) < 1000) {
        report.unchanged++
        continue
      }
      const result = await this.ingestor.ingestPath(baseId, file.absPath, file.relPath)
      if (result.status === 'failed') {
        report.failed++
        report.items.push({ path: file.relPath, action: 'failed', error: result.error })
      } else if (result.status === 'unchanged') {
        report.unchanged++
      } else {
        const action = current ? 'updated' : 'created'
        report[action]++
        report.items.push({ path: file.relPath, action })
      }
    }

    for (const doc of existing.values()) {
      if (seen.has(doc.relPath)) continue
      this.store.deleteDocument(doc.id)
      report.deleted++
      report.items.push({ path: doc.relPath, action: 'deleted' })
    }
    return report
  }
}
