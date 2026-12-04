import { join } from 'node:path';

// The two runtimes use the same pinned FP16 weights. Check pooling and
// tokenization against the portable CPU worker before sharing an index.
const passages = [
  'Saturn is a planet with rings.',
  'El violín tiene cuatro cuerdas. 雨量以毫米计量。',
  'Ink, paper and type. '.repeat(32),
];

export class ParallelIndex {
  constructor(engine, store, driver) {
    this.engine = engine;
    this.store = store;
    this.driver = driver;
    this.state = { status: 'waiting' };
  }
  get enabled() {
    return !this.engine.closed && !!this.driver && this.store.settings().device === 'auto';
  }
  async prepare(retry = false) {
    if (!this.enabled || this.engine.closed || this.engine.state.status !== 'ready') return;
    if (this.task) return this.task;
    if (this.state.status === 'ready' || (!retry && this.state.status === 'error')) return;
    this.state = { status: 'preparing' };
    this.task = this.qualify().catch(error => {
      this.state = { status: 'error', message: String(error.message || error).slice(0, 500) };
    }).finally(() => { this.task = undefined; });
    return this.task;
  }
  async qualify() {
    await this.driver.prepare(join(this.engine.root, 'embedding'));
    for (const passage of passages) {
      if (this.engine.closed || !this.enabled) {
        this.state = { status: 'waiting' };
        return;
      }
      const reference = await this.engine.cpu(passage);
      const actual = await this.driver.reference(passage);
      const cosine = reference.reduce((sum, v, i) => sum + v * actual[i], 0);
      if (reference.length !== 1024 || actual.length !== 1024 || !(cosine >= 0.995)) {
        throw new Error('Parallel embedding output differs from the local CPU reference.');
      }
    }
    this.state = { status: 'ready' };
  }
  async embed(texts, signal) {
    try {
      const vectors = await this.driver.embed(texts, signal);
      if (vectors.length !== texts.length) throw new Error('Incomplete parallel embedding batch.');
      return vectors;
    } catch (error) {
      signal?.throwIfAborted();
      if (this.engine.closed) throw error;
      this.state = { status: 'error', message: String(error.message || error).slice(0, 500) };
      return undefined;
    }
  }
}
