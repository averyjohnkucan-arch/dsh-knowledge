/**
 * Multi-lane local embedding accelerator.
 *
 * One OpenVINO worker process per lane (Intel iGPU, discrete NVIDIA GPU,
 * NPU, and N CPU instances), all fed from a single queue of individual texts.
 * An idle lane pulls the next batch (8 texts for the dynamic-shape iGPU/dGPU/
 * CPU graphs, 1 for the NPU's static graph), so the fastest device naturally
 * completes the most work while slower lanes add capacity instead of
 * serializing the queue. Results are resolved in the caller's original order.
 *
 * CPU lanes are sized to the host: each worker is compiled with
 * INFERENCE_NUM_THREADS (default 4) and the pool derives the worker count from
 * `cores - localEmbeddingCpuReserve`, so it uses the machine without
 * oversubscribing interactive work.
 *
 * The discrete GPU lane is separately spawned (OpenVINO compiles GPU.0 and
 * GPU.1 far faster in isolation than together) and can be parked temporarily
 * with `setMainGpuAllowed(false)` so interactive models/OCR keep the dGPU.
 *
 * The pool is lazy: construction never spawns a process, so an unavailable
 * NPU, dGPU or CPU can never break plugin startup. The first embed() warms
 * every lane once; a lane that fails qualification is disabled (and logged)
 * while the remaining lanes keep serving. A lane that fails later is marked
 * dead and its in-flight texts are requeued to another live lane exactly once.
 * @module dsh-knowledge/knowledge/multilane-embed
 */

import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { IgpuEmbedder } from './igpu-embed.js'

export type EmbeddingLaneKind = 'igpu' | 'npu' | 'cpu' | 'main'

/** One worker slot in the pool. `device` is the user-facing status name. */
export interface EmbeddingLaneDescriptor {
  readonly kind: EmbeddingLaneKind
  readonly device: string
  readonly workerDevice: string
  readonly batchSize: number
  /** OpenVINO CPU threads for a CPU worker; absent for accelerator lanes. */
  readonly threads?: number
  /** Disjoint Linux CPU set assigned to a CPU worker (e.g. `4-7`). */
  readonly affinity?: string
}

export interface MultiLaneLogger {
  warn(message: string): void
  info?(message: string): void
}

export interface MultiLaneEmbedderOptions {
  readonly python: string
  readonly modelDir: string
  readonly workerPath: string
  /** `auto` (default), comma-separated `igpu,npu,main,cpu`, or `''` to disable. */
  readonly lanes?: string
  /** Explicit CPU worker count; unset derives it from `cores - cpuReserve`. */
  readonly cpuInstances?: number
  /** OpenVINO threads per CPU worker (default 4, minimum 2). */
  readonly cpuThreads?: number
  /** Cores reserved for system/interactive work (default 4, 0–64). */
  readonly cpuReserve?: number
  /** Pin each CPU worker to a disjoint core range with taskset (default true). */
  readonly cpuAffinity?: boolean
  /** Include the discrete GPU (GPU.1) lane in `auto` (default true). */
  readonly mainGpu?: boolean
  /** Keep `localEmbeddingDevice` as a single-device override. */
  readonly device?: 'auto' | 'npu' | 'igpu' | 'cpu'
  /** Per-request budget; a timeout marks the lane dead like any other error. */
  readonly timeoutMs?: number
  readonly logger?: MultiLaneLogger
  readonly env?: NodeJS.ProcessEnv
  /** Test hook: force NPU availability when resolving `auto`. */
  readonly npuAvailable?: boolean
  /** Test hook: override `availableParallelism()` when sizing CPU lanes. */
  readonly cores?: number
}

export interface MultiLaneLaneStatus {
  readonly device: string
  readonly enabled: boolean
  readonly qualified: boolean
  readonly pending: number
  readonly completed: number
  /** CPU lanes only: OpenVINO threads this worker was compiled with. */
  readonly threads?: number
  readonly lastError?: string
}

export interface MultiLaneStatus {
  readonly configured: string
  readonly modelDir: string
  readonly device: string
  readonly lastDevice?: string
  readonly lanes: readonly MultiLaneLaneStatus[]
  /** False while the discrete GPU lane is parked for interactive work. */
  readonly mainGpuAllowed: boolean
  /** Texts successfully embedded by the pool. */
  readonly texts: number
  /** Exponentially weighted texts/second. */
  readonly throughput: number
}

export const CPU_LANE_COUNT_MAX = 16
export const CPU_LANE_BATCH = 8
export const IGPU_LANE_BATCH = 8
export const MAIN_LANE_BATCH = 8
export const NPU_LANE_BATCH = 1
export const CPU_THREADS_DEFAULT = 4
export const CPU_THREADS_MIN = 2
export const CPU_RESERVE_DEFAULT = 4
export const CPU_RESERVE_MAX = 64
export const MULTILANE_TIMEOUT_MS = 300_000
export const MAIN_GPU_ENV = 'DSH_KNOWLEDGE_ALLOW_MAIN_GPU'

const WARMUP_TEXT = 'A short embedding warmup sentence.'

interface CallState {
  readonly total: number
  readonly results: number[][]
  done: number
  settled: boolean
  readonly resolve: (vectors: number[][]) => void
  readonly reject: (error: unknown) => void
}

interface Job {
  readonly call: CallState
  readonly index: number
  readonly text: string
  readonly priority: 'query' | 'bulk'
  attempts: number
}

interface Lane extends EmbeddingLaneDescriptor {
  readonly worker: IgpuEmbedder
  enabled: boolean
  qualified: boolean
  busy: boolean
  pending: number
  completed: number
  lastError?: string
  loop?: Promise<void>
}

export interface EmbeddingCpuTopology {
  /** Number of CPU worker processes. */
  readonly count: number
  /** OpenVINO threads per worker. */
  readonly threads: number
  /** Total CPU threads available for embedding work (cores - reserve). */
  readonly budget: number
  /** First core in the CPU budget: the reserve is left to the system. */
  readonly offset: number
}

function finiteNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Size CPU lanes from the host. Batch-8 CPU embedding does not scale with
 * thread count beyond ~4 threads, so the default is several 4-thread workers
 * rather than one wide worker. Reserve keeps interactive/system work free;
 * an explicit `instances` count overrides the derived worker count but is
 * still capped so `count * threads` never exceeds the budget.
 */
export function resolveEmbeddingCpuTopology(options: {
  readonly cores?: number
  readonly reserve?: number
  readonly threads?: number
  readonly instances?: number
} = {}): EmbeddingCpuTopology {
  const cores = Math.max(1, Math.floor(finiteNumber(options.cores, availableParallelism())))
  const reserve = clampInteger(finiteNumber(options.reserve, CPU_RESERVE_DEFAULT), 0, CPU_RESERVE_MAX)
  // Keep at least two threads available even on a tiny/over-reserved host.
  const effectiveReserve = Math.min(reserve, Math.max(0, cores - 2))
  const budget = Math.max(2, cores - effectiveReserve)
  const threads = clampInteger(finiteNumber(options.threads, CPU_THREADS_DEFAULT), CPU_THREADS_MIN, 64)
  const maxWorkers = Math.max(1, Math.floor(budget / threads))
  const requested = options.instances === undefined
    ? maxWorkers
    : clampInteger(options.instances, 1, CPU_LANE_COUNT_MAX)
  const count = Math.min(CPU_LANE_COUNT_MAX, maxWorkers, requested)
  const effectiveThreads = Math.min(threads, Math.max(1, Math.floor(budget / count)))
  return { count, threads: effectiveThreads, budget, offset: effectiveReserve }
}

/** `/dev/accel0` (and the newer per-class directory) marks a usable NPU. */
export function npuDevicePresent(): boolean {
  return existsSync('/dev/accel0') || existsSync('/dev/accel/accel0')
}

function igpuDescriptor(): EmbeddingLaneDescriptor {
  return { kind: 'igpu', device: 'GPU.0', workerDevice: 'igpu', batchSize: IGPU_LANE_BATCH }
}

function mainDescriptor(): EmbeddingLaneDescriptor {
  return { kind: 'main', device: 'GPU.1', workerDevice: 'main', batchSize: MAIN_LANE_BATCH }
}

function npuDescriptor(): EmbeddingLaneDescriptor {
  return { kind: 'npu', device: 'NPU', workerDevice: 'npu', batchSize: NPU_LANE_BATCH }
}

function cpuDescriptor(threads: number, affinity?: string): EmbeddingLaneDescriptor {
  return { kind: 'cpu', device: 'CPU', workerDevice: 'cpu', batchSize: CPU_LANE_BATCH, threads, ...(affinity !== undefined ? { affinity } : {}) }
}

function cpuDescriptors(topology: EmbeddingCpuTopology, pinCpus = true): EmbeddingLaneDescriptor[] {
  return Array.from({ length: topology.count }, (_, index) => {
    const start = topology.offset + index * topology.threads
    const affinity = pinCpus ? `${start}-${start + topology.threads - 1}` : undefined
    return cpuDescriptor(topology.threads, affinity)
  })
}

/**
 * Resolve a lane topology from the configured spec. `auto` probes the NPU
 * (`/dev/accel0`) and includes the discrete GPU when `mainGpu` allows it, then
 * sizes CPU workers from the host. Explicit specs name lanes directly so an
 * operator can, for example, leave the iGPU free and run `cpu:2,npu`.
 * `localEmbeddingDevice` remains a single-device override and never selects
 * the dGPU (explicit cpu/igpu/npu modes must not touch GPU.1).
 */
export function resolveEmbeddingLaneDescriptors(options: {
  readonly lanes?: string
  readonly cpuInstances?: number
  readonly cpuThreads?: number
  readonly cpuReserve?: number
  readonly cpuAffinity?: boolean
  readonly mainGpu?: boolean
  readonly device?: 'auto' | 'npu' | 'igpu' | 'cpu'
  readonly cores?: number
  readonly npuAvailable?: boolean
} = {}): EmbeddingLaneDescriptor[] {
  const device = options.device ?? 'auto'
  const mainGpu = options.mainGpu !== false
  const pinCpus = options.cpuAffinity !== false
  const topology = (instances?: number): EmbeddingCpuTopology => resolveEmbeddingCpuTopology({
    cores: options.cores,
    reserve: options.cpuReserve,
    threads: options.cpuThreads,
    instances,
  })
  if (device !== 'auto') {
    if (device === 'cpu') return cpuDescriptors(topology(options.cpuInstances), pinCpus)
    if (device === 'igpu') return [igpuDescriptor()]
    return [npuDescriptor()]
  }
  const spec = (options.lanes ?? 'auto').trim()
  if (spec === '') return []
  if (spec.toLowerCase() === 'auto') {
    const npuAvailable = options.npuAvailable ?? npuDevicePresent()
    const descriptors: EmbeddingLaneDescriptor[] = [igpuDescriptor()]
    if (npuAvailable) descriptors.push(npuDescriptor())
    if (mainGpu) descriptors.push(mainDescriptor())
    descriptors.push(...cpuDescriptors(topology(options.cpuInstances), pinCpus))
    return descriptors
  }
  let igpu = false
  let npu = false
  let main = false
  let wantCpu = false
  let cpuCount: number | undefined
  for (const raw of spec.split(',')) {
    const token = raw.trim().toLowerCase()
    if (token === '') continue
    if (token === 'igpu') { igpu = true; continue }
    if (token === 'npu') { npu = true; continue }
    if (token === 'main' || token === 'gpu1' || token === 'gpu.1') { main = true; continue }
    const cpu = /^cpu(?::(\d+))?$/.exec(token)
    if (cpu !== null) {
      wantCpu = true
      if (cpu[1] !== undefined) {
        cpuCount = Math.max(cpuCount ?? 0, clampInteger(Number(cpu[1]), 1, CPU_LANE_COUNT_MAX))
      }
    }
    // Unknown tokens are ignored rather than thrown, so a typo in a deployment
    // config can never take the plugin down during configuration load.
  }
  const descriptors: EmbeddingLaneDescriptor[] = []
  if (igpu) descriptors.push(igpuDescriptor())
  if (npu) descriptors.push(npuDescriptor())
  if (main && mainGpu) descriptors.push(mainDescriptor())
  if (wantCpu) descriptors.push(...cpuDescriptors(topology(cpuCount ?? options.cpuInstances), pinCpus))
  return descriptors
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function validVector(value: unknown): value is number[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every(item => typeof item === 'number' && Number.isFinite(item))
}

/** Per-lane worker environment: dGPU opt-in and CPU thread budget. */
function laneEnvironment(options: MultiLaneEmbedderOptions, descriptor: EmbeddingLaneDescriptor): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env }
  if (descriptor.kind === 'main') env[MAIN_GPU_ENV] = '1'
  if (descriptor.kind === 'cpu' && descriptor.threads !== undefined) {
    env.INFERENCE_NUM_THREADS = String(descriptor.threads)
    // Some OpenVINO CPU builds still consult OpenMP first; set both so a
    // worker never grabs more cores than its lane was sized for.
    env.OMP_NUM_THREADS = String(descriptor.threads)
  }
  return env
}

/**
 * A pool of OpenVINO workers sharing one work queue. The public shape matches
 * `IgpuEmbedder` (`embed`, `status`, `dispose`) so it can replace it behind
 * `setLocalEmbedOverride` without touching retrieval or chunking.
 */
export class MultiLaneEmbedder {
  private readonly lanes: Lane[]
  private readonly queryQueue: Job[] = []
  private readonly bulkQueue: Job[] = []
  private readonly waiters: Array<() => void> = []
  private readonly activeCalls = new Set<CallState>()
  private readonly timeoutMs: number
  private ready: Promise<void> | undefined
  private startupError: Error | undefined
  private liveFailure: Error | undefined
  private disposed = false
  private mainPaused = false
  private lastDevice: string | undefined
  private totalTexts = 0
  private readonly completionWindow: Array<{ at: number; count: number }> = []

  constructor(private readonly options: MultiLaneEmbedderOptions) {
    this.timeoutMs = options.timeoutMs ?? MULTILANE_TIMEOUT_MS
    const descriptors = resolveEmbeddingLaneDescriptors({
      lanes: options.lanes,
      cpuInstances: options.cpuInstances,
      cpuThreads: options.cpuThreads,
      cpuReserve: options.cpuReserve,
      cpuAffinity: options.cpuAffinity,
      mainGpu: options.mainGpu,
      device: options.device,
      npuAvailable: options.npuAvailable,
      cores: options.cores,
    })
    this.lanes = descriptors.map(descriptor => ({
      ...descriptor,
      worker: new IgpuEmbedder({
        python: options.python,
        modelDir: options.modelDir,
        workerPath: options.workerPath,
        device: descriptor.workerDevice,
        timeoutMs: this.timeoutMs,
        env: laneEnvironment(options, descriptor),
        affinity: descriptor.affinity,
      }),
      enabled: true,
      qualified: false,
      busy: false,
      pending: 0,
      completed: 0,
    }))
  }

  /** Park (false) or resume (true) the GPU.1 lane; an in-flight batch finishes. */
  setMainGpuAllowed(allowed: boolean): void {
    const paused = !allowed
    if (this.mainPaused === paused) return
    this.mainPaused = paused
    // Wake the main loop so a paused lane stops pulling and a resumed one
    // starts pulling immediately; the other lanes need no wake-up.
    this.notify()
  }

  pauseMainGpu(): void {
    this.setMainGpuAllowed(false)
  }

  resumeMainGpu(): void {
    this.setMainGpuAllowed(true)
  }

  /** Snapshot for diagnostics; never spawns a worker. */
  status(): MultiLaneStatus {
    return {
      configured: this.options.lanes ?? 'auto',
      modelDir: this.options.modelDir,
      device: this.options.device ?? 'auto',
      lastDevice: this.lastDevice,
      lanes: this.lanes.map(lane => ({
        device: lane.device,
        enabled: lane.enabled,
        qualified: lane.qualified,
        pending: lane.pending,
        completed: lane.completed,
        ...(lane.threads !== undefined ? { threads: lane.threads } : {}),
        ...(lane.lastError !== undefined ? { lastError: lane.lastError } : {}),
      })),
      mainGpuAllowed: !this.mainPaused,
      texts: this.totalTexts,
      throughput: this.currentThroughput(),
    }
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    if (texts.length === 0) return []
    await this.ensureReady()
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    if (this.liveFailure !== undefined) throw this.liveFailure
    if (!this.lanes.some(lane => lane.enabled && lane.qualified)) {
      throw new Error('multi-lane embedding has no live lanes')
    }
    let resolveCall!: (vectors: number[][]) => void
    let rejectCall!: (error: unknown) => void
    const promise = new Promise<number[][]>((resolve, reject) => {
      resolveCall = resolve
      rejectCall = reject
    })
    const call: CallState = {
      total: texts.length,
      results: new Array<number[]>(texts.length),
      done: 0,
      settled: false,
      resolve: resolveCall,
      reject: rejectCall,
    }
    this.activeCalls.add(call)
    // A one-text call is a query: give it priority and prefer the NPU, which
    // is fastest for a single row. Bulk calls let every lane compete.
    const priority = texts.length === 1 ? 'query' : 'bulk'
    const jobs = texts.map((text, index): Job => ({ call, index, text, priority, attempts: 0 }))
    if (priority === 'query') this.queryQueue.push(...jobs)
    else this.bulkQueue.push(...jobs)
    this.notify()
    return promise
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const error = new Error('multi-lane embedder disposed')
    this.failQueued(error)
    for (const call of [...this.activeCalls]) this.fail(call, error)
    this.notify()
    const loops = this.lanes
      .map(lane => lane.loop)
      .filter((loop): loop is Promise<void> => loop !== undefined)
    // Killing a worker rejects its in-flight request, which lets the lane loop
    // observe disposal and exit; waiting for both prevents orphan children.
    await Promise.allSettled(this.lanes.map(lane => lane.worker.dispose()))
    await Promise.allSettled(loops)
    this.lanes.length = 0
    this.waiters.length = 0
  }

  private async ensureReady(): Promise<void> {
    if (this.startupError !== undefined) throw this.startupError
    if (this.ready !== undefined) {
      await this.ready
      return
    }
    const ready = this.start()
    this.ready = ready
    try {
      await ready
    } catch (error) {
      if (this.ready === ready) this.ready = undefined
      this.startupError = error instanceof Error ? error : new Error(errorMessage(error))
      throw this.startupError
    }
  }

  private async start(): Promise<void> {
    if (this.lanes.length === 0) {
      throw new Error('multi-lane embedding is not configured with any lanes')
    }
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    await Promise.all(this.lanes.map(lane => this.qualify(lane)))
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    const live = this.lanes.filter(lane => lane.enabled && lane.qualified)
    if (live.length === 0) {
      const detail = this.lanes
        .map(lane => `${lane.device}: ${lane.lastError ?? 'unavailable'}`)
        .join('; ')
      throw new Error(`multi-lane embedding is unavailable (${detail})`)
    }
    for (const lane of live) {
      lane.loop = this.runLane(lane).catch(error => {
        lane.enabled = false
        lane.qualified = false
        lane.lastError = errorMessage(error)
        this.options.logger?.warn(`knowledge: embedding lane ${lane.device} stopped: ${lane.lastError}`)
        if (!this.lanes.some(candidate => candidate.enabled)) this.failQueued(error instanceof Error ? error : new Error(errorMessage(error)))
      })
    }
    this.options.logger?.info?.(`knowledge: multi-lane embedding ready (${live.map(lane => lane.device).join(', ')})`)
  }

  /** Spawn one worker and prove it with a short text; never throws. */
  private async qualify(lane: Lane): Promise<void> {
    try {
      const [vector] = await lane.worker.embed([WARMUP_TEXT])
      if (!validVector(vector)) throw new Error('worker returned an invalid warmup vector')
      lane.qualified = true
      lane.lastError = undefined
      this.lastDevice = lane.worker.status().lastDevice ?? lane.device
    } catch (error) {
      lane.enabled = false
      lane.qualified = false
      lane.lastError = errorMessage(error)
      this.options.logger?.warn(`knowledge: embedding lane ${lane.device} disabled: ${lane.lastError}`)
      void lane.worker.dispose().catch(() => {})
    }
  }

  private async runLane(lane: Lane): Promise<void> {
    while (!this.disposed && lane.enabled) {
      const batch = this.takeBatch(lane)
      if (batch.length === 0) {
        await this.waitForWork()
        continue
      }
      lane.busy = true
      lane.pending += batch.length
      try {
        const vectors = await lane.worker.embed(batch.map(job => job.text))
        if (this.disposed) {
          for (const job of batch) this.fail(job.call, new Error('multi-lane embedder disposed'))
          continue
        }
        this.completeBatch(lane, batch, vectors)
      } catch (error) {
        this.handleLaneFailure(lane, batch, error)
      } finally {
        lane.pending -= batch.length
        lane.busy = false
        this.notify()
      }
    }
  }

  /**
   * Take the next batch for a lane. Non-NPU lanes leave pending queries to an
   * idle NPU; the NPU takes queries first and can still drain bulk work when
   * the query queue is empty.
   */
  private takeBatch(lane: Lane): Job[] {
    // Queue dGPU work while the lane is parked for interactive models/OCR.
    // The lane keeps its compiled worker; only new batches are withheld.
    if (lane.kind === 'main' && this.mainPaused) return []
    const npu = this.lanes.find(candidate => candidate.kind === 'npu' && candidate.enabled && candidate.qualified)
    const preferNpu = lane.kind !== 'npu' && npu !== undefined && !npu.busy && this.hasPending(this.queryQueue)
    const queues = preferNpu ? [this.bulkQueue] : [this.queryQueue, this.bulkQueue]
    const batch: Job[] = []
    for (const queue of queues) {
      while (batch.length < lane.batchSize && queue.length > 0) {
        const job = queue.shift()
        if (job === undefined) break
        if (!job.call.settled) batch.push(job)
      }
      if (batch.length > 0) break
    }
    return batch
  }

  private hasPending(queue: readonly Job[]): boolean {
    return queue.some(job => !job.call.settled)
  }

  private async waitForWork(): Promise<void> {
    if (this.disposed) return
    await new Promise<void>(resolve => { this.waiters.push(resolve) })
  }

  private notify(): void {
    const waiters = this.waiters.splice(0)
    for (const wake of waiters) wake()
  }

  private completeBatch(lane: Lane, batch: readonly Job[], vectors: number[][]): void {
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error(`embedding lane ${lane.device} returned ${Array.isArray(vectors) ? vectors.length : 'invalid'} vectors for ${batch.length} texts`)
    }
    const dimension = vectors[0]?.length
    if (vectors.some(vector => !validVector(vector) || vector.length !== dimension)) {
      throw new Error(`embedding lane ${lane.device} returned invalid vectors for ${batch.length} texts`)
    }
    for (let index = 0; index < batch.length; index++) {
      const job = batch[index]
      const vector = vectors[index]
      if (job === undefined || vector === undefined || job.call.settled) continue
      job.call.results[job.index] = vector
      job.call.done += 1
      lane.completed += 1
      this.totalTexts += 1
      if (job.call.done === job.call.total) this.succeed(job.call)
    }
    this.recordThroughput(batch.length)
    this.lastDevice = lane.worker.status().lastDevice ?? lane.device
  }

  private recordThroughput(count: number): void {
    if (count <= 0) return
    this.completionWindow.push({ at: Date.now(), count })
    this.pruneCompletionWindow(Date.now())
  }

  /**
   * Aggregate texts/second over a short sliding window, not one lane's batch
   * rate: with several lanes completing concurrently, a per-batch EMA would
   * report one worker's throughput instead of the pool's. Computed on read so
   * an idle pool decays to zero instead of reporting a stale burst forever.
   */
  private currentThroughput(now = Date.now()): number {
    this.pruneCompletionWindow(now)
    const oldest = this.completionWindow[0]
    if (oldest === undefined) return 0
    const seconds = Math.max(250, now - oldest.at) / 1000
    const completed = this.completionWindow.reduce((sum, entry) => sum + entry.count, 0)
    return completed / seconds
  }

  private pruneCompletionWindow(now: number): void {
    while (this.completionWindow.length > 0 && now - this.completionWindow[0]!.at > 5_000) {
      this.completionWindow.shift()
    }
  }

  private handleLaneFailure(lane: Lane, batch: readonly Job[], error: unknown): void {
    const message = errorMessage(error)
    if (this.disposed) {
      for (const job of batch) this.fail(job.call, error instanceof Error ? error : new Error(message))
      return
    }
    lane.enabled = false
    lane.qualified = false
    lane.lastError = message
    this.options.logger?.warn(`knowledge: embedding lane ${lane.device} failed and was disabled: ${message}`)
    void lane.worker.dispose().catch(() => {})
    const live = this.lanes.filter(candidate => candidate !== lane && candidate.enabled && candidate.qualified)
    for (const job of batch) {
      if (job.call.settled) continue
      if (live.length > 0 && job.attempts < 1) {
        job.attempts += 1
        this.enqueue(job)
      } else {
        this.fail(job.call, error instanceof Error ? error : new Error(message))
      }
    }
    this.notify()
    if (!this.lanes.some(candidate => candidate.enabled)) {
      // Remember the terminal state: a later embed() must reject immediately
      // instead of enqueuing work that no lane can ever drain.
      this.liveFailure = new Error(`multi-lane embedding has no live lanes: ${message}`)
      this.failQueued(this.liveFailure)
    }
  }

  private enqueue(job: Job): void {
    if (job.priority === 'query') this.queryQueue.push(job)
    else this.bulkQueue.push(job)
  }

  private failQueued(error: Error): void {
    for (const queue of [this.queryQueue, this.bulkQueue]) {
      for (const job of queue.splice(0)) this.fail(job.call, error)
    }
  }

  private succeed(call: CallState): void {
    if (call.settled) return
    call.settled = true
    this.activeCalls.delete(call)
    call.resolve(call.results)
  }

  private fail(call: CallState, error: unknown): void {
    if (call.settled) return
    call.settled = true
    this.activeCalls.delete(call)
    call.reject(error)
  }
}
