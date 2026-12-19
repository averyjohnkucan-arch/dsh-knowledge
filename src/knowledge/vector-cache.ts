/** Per-document segments keep publication and removal independent of the
 * size of the rest of a base. During reindex, old and new widths may coexist. */
interface Segment {
  ids: string[]
  models: Array<string | undefined>
  vectors: Float32Array[]
  norms: number[]
}
interface CachedDocument {
  bytes: number
  count: number
  widths: Map<number, Segment>
}

export function magnitude(vector: Float32Array): number {
  let squares = 0
  for (let i = 0; i < vector.length; i++) squares += vector[i]! * vector[i]!
  return Math.sqrt(squares)
}

/** Cosine similarity between two equal-length float32 vectors (true cosine,
 *  correct for raw and unit-normalized vectors alike; NaN-safe). */
export function cosineFloat32(a: Float32Array, b: Float32Array, normA: number, normB = magnitude(b)): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let i = 0
  for (; i + 7 < a.length; i += 8) {
    dot = dot + a[i]! * b[i]! + a[i + 1]! * b[i + 1]! + a[i + 2]! * b[i + 2]! + a[i + 3]! * b[i + 3]!
      + a[i + 4]! * b[i + 4]! + a[i + 5]! * b[i + 5]! + a[i + 6]! * b[i + 6]! + a[i + 7]! * b[i + 7]!
  }
  for (; i < a.length; i++) dot += a[i]! * b[i]!
  const norm = normA * normB
  if (norm === 0) return 0
  const cosine = dot / norm
  return Number.isFinite(cosine) ? Math.max(0, Math.min(1, cosine)) : 0
}

export class VectorCache {
  readonly documents = new Map<string, CachedDocument>()
  count = 0
  bytes = 0
  overflow = false
  complete = false
  lastRow?: number

  constructor(readonly version: number, readonly paged: boolean) {}

  append(docId: string, id: string, vector: Float32Array, model?: string): void {
    if (!vector.length) return
    // Charge backing storage, UTF-16 strings and conservative allowances for
    // entries, array slots and segment bookkeeping.
    let added = 160 + 2 * (id.length + (model?.length ?? 0))
    let doc = this.documents.get(docId)
    if (!doc) {
      this.documents.set(docId, doc = { count: 0, bytes: 0, widths: new Map() })
      added += 512 + 2 * docId.length
    }
    let segment = doc.widths.get(vector.length)
    if (!segment) {
      segment = { ids: [], models: [], vectors: [], norms: [] }
      added += 512
      doc.widths.set(vector.length, segment)
    }
    added += vector.byteLength + 128
    segment.vectors.push(vector)
    segment.norms.push(magnitude(vector))
    segment.ids.push(id)
    segment.models.push(model)
    doc.bytes += added
    this.bytes += added
    doc.count++
    this.count++
  }

  remove(docId: string): void {
    const doc = this.documents.get(docId)
    if (!doc) return
    this.count -= doc.count
    this.bytes -= doc.bytes
    this.documents.delete(docId)
  }
}

interface Score { id: string; score: number }

/** Stable top-k across cached vectors and exact page rescoring.
 * Discarding the lower half periodically bounds allocations on large bases. */
export class BestScores {
  private readonly rows: Score[] = []
  private threshold = -Infinity

  private readonly limit: number

  constructor(limit: number) {
    this.limit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.MAX_SAFE_INTEGER
  }

  offer(id: string, score: number): void {
    if (score <= this.threshold || this.limit <= 0) return
    this.rows.push({ id, score })
    if (this.rows.length >= Math.max(128, this.limit * 2)) this.trim()
  }

  private trim(): void {
    this.rows.sort((a, b) => b.score - a.score)
    if (this.rows.length > this.limit) {
      this.rows.length = this.limit
      this.threshold = this.rows.at(-1)!.score
    }
  }

  /** A tie loses to the earlier row. Until k exact scores are known,
   * every row can still win, even one with a zero score. */
  cutoff(): number {
    if (this.limit <= 0) return Infinity
    if (this.rows.length < this.limit) return -Infinity
    this.trim()
    return this.rows.at(-1)!.score
  }

  winners(): Score[] {
    this.trim()
    return this.rows
  }
}
