// Adapted from Soren-ABT/dsh-knowledge, src/knowledge/vector-quantization.ts (6be6916).
/** Layout v2. A block covers a fixed interval of stable FTS keys. A page
 * contains only one base, document, model and dimension. Keep scales, byte offsets and
 * codes in contiguous arrays so a search crosses SQLite once per page. */
export const BLOCK_ROWS = 128
export const MAX_DIMENSIONS = 8192
const HEADER_BYTES = 7
const ERROR_SCALE = 32768
// Unit-vector residuals are at most sqrt(2) because the code and
// document have nonnegative dot product. One uint16 per row suffices.
const RESIDUAL_MARGIN = 0.00001
const COSINE_MARGIN = 0.0000002

interface PageRow {
  seq: number
  blob: Uint8Array
}

export function packPage(rows: PageRow[], dimensions: number): Uint8Array {
  const data = new Uint8Array(rows.length * (HEADER_BYTES + dimensions))
  const inverseNorm = new Float32Array(data.buffer, 0, rows.length)
  const errors = new Uint16Array(data.buffer, 4 * rows.length, rows.length)
  const offsets = new Uint8Array(data.buffer, 6 * rows.length, rows.length)
  const values = new Int8Array(data.buffer, HEADER_BYTES * rows.length)
  for (let i = 0; i < rows.length; i++) {
    const { seq, blob } = rows[i]
    offsets[i] = (seq - 1) % BLOCK_ROWS
    const bytes = blob.byteOffset % 4 ? Uint8Array.from(blob) : blob
    const source = new Float32Array(bytes.buffer, bytes.byteOffset, dimensions)
    let peak = 0
    for (let j = 0; j < dimensions; j++) peak = Math.max(peak, Math.abs(source[j]))
    // As in the exact scorer, zero and non-finite vectors score zero.
    if (!peak || !Number.isFinite(peak)) continue
    const scale = 127 / peak
    const start = i * dimensions
    let squared = 0, sourceSquared = 0, dot = 0
    for (let j = 0; j < dimensions; j++) {
      const code = Math.round(source[j] * scale)
      values[start + j] = code
      squared += code * code
      sourceSquared += source[j] * source[j]
      dot += code * source[j]
    }
    inverseNorm[i] = 1 / Math.sqrt(squared)
    // Squared distance between directions = 2 - 2 cos(x,c). At most 8192 terms
    // accumulated in float64 have relative error < 1e-12 per positive
    // sum. Pad before rounding upward, including near-zero cancellation.
    const cosine = dot / Math.sqrt(sourceSquared * squared)
    const distance = Math.sqrt(Math.max(0, 2 - 2 * cosine))
    errors[i] = Math.ceil((distance + RESIDUAL_MARGIN) * ERROR_SCALE)
  }
  return data
}

/** The original unit vector lies in an angular cap around its code.
 * In the plane spanning the query and code, rotate toward the query
 * through at most that angle. This bounds the best possible original
 * cosine. Clamp the bound exactly as the final scorer clamps scores. */
function upperCosine(estimate: number, errorCode: number): number {
  if (!Number.isFinite(estimate)) return 0
  // Cover roundoff in the float32 inverse norm (< 6e-8 relative) and
  // float64 dot products, including cancellation after normalization.
  const cosine = Math.max(-1, estimate + COSINE_MARGIN)
  const error = errorCode / ERROR_SCALE
  const cap = 1 - 0.5 * error * error
  if (cosine >= cap) return 1
  const tangent = Math.sqrt((1 - cosine * cosine) * (1 - cap * cap))
  return Math.max(0, Math.min(1, cosine * cap + tangent + COSINE_MARGIN))
}

/** Retain every row that could beat the exact cutoff, even if thousands
 * of rows share a code. The cutoff comes exclusively from float32 rows
 * in earlier blocks. Equal scores there already win the stable tie. */
export function collectCandidates(
  block: number, dimensions: number, size: number, data: Uint8Array,
  query: Float32Array, norm: number, threshold: number,
  omitted: ReadonlySet<number> | undefined, candidates: number[],
): number | undefined {
  const width = dimensions > MAX_DIMENSIONS ? 0 : dimensions
  if (size < 1 || size > BLOCK_ROWS || dimensions < 1 || data.byteLength !== size * (HEADER_BYTES + width)) {
    return undefined
  }
  const bytes = data.byteOffset % 4 ? Uint8Array.from(data) : data
  const inverseNorm = new Float32Array(bytes.buffer, bytes.byteOffset, size)
  const errors = new Uint16Array(bytes.buffer, bytes.byteOffset + 4 * size, size)
  const offsets = new Uint8Array(bytes.buffer, bytes.byteOffset + 6 * size, size)
  const codes = new Int8Array(bytes.buffer, bytes.byteOffset + HEADER_BYTES * size, width * size)
  const aligned = dimensions - dimensions % 4
  let count = 0
  for (let i = 0, p = 0; i < size; i++, p += dimensions) {
    const key = 1 + block * BLOCK_ROWS + offsets[i]
    if (omitted?.has(key)) continue
    count++
    if (dimensions !== query.length || threshold >= 1) continue
    let dot = 0
    for (let j = 0; j < aligned; j += 4) {
      dot += codes[p + j] * query[j] + codes[p + j + 1] * query[j + 1]
        + codes[p + j + 2] * query[j + 2] + codes[p + j + 3] * query[j + 3]
    }
    for (let j = aligned; j < dimensions; j++) dot += codes[p + j] * query[j]
    const upper = inverseNorm[i] ? upperCosine(dot * inverseNorm[i] / norm, errors[i]) : 0
    if (upper > threshold) candidates.push(key)
  }
  return count
}
