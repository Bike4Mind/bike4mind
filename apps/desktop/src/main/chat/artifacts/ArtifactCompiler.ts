import { createHash } from 'node:crypto';
import type { Worker } from 'node:worker_threads';
import {
  ArtifactCompileRequestSchema,
  type ArtifactCompileFailure,
  type ArtifactCompileRequest,
  type ArtifactCompileResult,
} from '@shared/artifactCompile';

export const COMPILE_TIMEOUT_MS = 10_000;
const CACHE_LIMIT = 50;

export type CompileWorker = Pick<Worker, 'on' | 'postMessage' | 'terminate' | 'unref'>;

type Outcome = { result: ArtifactCompileResult; cacheable: boolean };

/**
 * Compiles artifacts in a worker thread, one at a time, remembering each result by content.
 *
 * A worker rather than a call here because Babel is synchronous: on this thread a large component
 * would hold up every window, and no timer could fire to give up on it.
 */
export class ArtifactCompiler {
  private worker: CompileWorker | null = null;
  /** Ends the compile in progress, if there is one. */
  private settle: ((outcome: Outcome) => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly cache = new Map<string, Promise<ArtifactCompileResult>>();

  constructor(
    private readonly createWorker: () => CompileWorker,
    private readonly timeoutMs = COMPILE_TIMEOUT_MS
  ) {}

  /** Never rejects: anything that stops a compile is a result the card can show. */
  compile(request: unknown): Promise<ArtifactCompileResult> {
    const parsed = ArtifactCompileRequestSchema.safeParse(request);
    if (!parsed.success) {
      return Promise.resolve({ ok: false, kind: 'compile', message: 'Invalid compile request.' });
    }

    const key = createHash('sha256').update(`${parsed.data.type}\0${parsed.data.content}`).digest('hex');
    const cached = this.cache.get(key);
    if (cached) {
      this.remember(key, cached);
      return cached;
    }

    const outcome = this.queue.then(() => this.run(parsed.data));
    this.queue = outcome;
    const result = outcome.then(({ result: compiled, cacheable }) => {
      if (!cacheable) this.cache.delete(key);
      return compiled;
    });
    this.remember(key, result);
    return result;
  }

  /** Insert as the newest entry, dropping the oldest past the limit. */
  private remember(key: string, result: Promise<ArtifactCompileResult>): void {
    this.cache.delete(key);
    this.cache.set(key, result);
    const oldest = this.cache.keys().next().value;
    if (this.cache.size > CACHE_LIMIT && oldest !== undefined) this.cache.delete(oldest);
  }

  private run(request: ArtifactCompileRequest): Promise<Outcome> {
    return new Promise(resolve => {
      const timer = setTimeout(
        () => this.abandonWorker({ ok: false, kind: 'timeout', message: 'The compile took too long.' }),
        this.timeoutMs
      );
      this.settle = outcome => {
        clearTimeout(timer);
        this.settle = null;
        resolve(outcome);
      };
      try {
        this.worker ??= this.startWorker();
        this.worker.postMessage(request);
      } catch (error) {
        this.abandonWorker(crashed(error instanceof Error ? error.message : String(error)));
      }
    });
  }

  private startWorker(): CompileWorker {
    const worker = this.createWorker();
    // An abandoned worker's last events must not end the compile its replacement is running.
    const ifCurrent = (act: () => void) => {
      if (this.worker === worker) act();
    };
    worker.on('message', (result: ArtifactCompileResult) =>
      ifCurrent(() => this.settle?.({ result, cacheable: true }))
    );
    worker.on('error', (error: Error) => ifCurrent(() => this.abandonWorker(crashed(error.message))));
    worker.on('exit', () => ifCurrent(() => this.abandonWorker(crashed('The compiler stopped unexpectedly.'))));
    // Idle between compiles, it must not keep the app from quitting.
    worker.unref();
    return worker;
  }

  /** Give up on the worker, so the next compile starts a fresh one. */
  private abandonWorker(result: ArtifactCompileFailure): void {
    const { worker } = this;
    this.worker = null;
    // Not waited on: the compile is over either way.
    void worker?.terminate().catch(() => undefined);
    this.settle?.({ result, cacheable: false });
  }
}

function crashed(message: string): ArtifactCompileFailure {
  return { ok: false, kind: 'compile', message };
}
