import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactCompiler, type CompileWorker } from './ArtifactCompiler';

const react = (content: string) => ({ type: 'react', content });

class FakeWorker extends EventEmitter {
  readonly requests: unknown[] = [];
  readonly terminate = vi.fn(async () => 0);
  readonly unref = vi.fn();
  constructor(private readonly onRequest: (worker: FakeWorker, request: { content: string }) => void) {
    super();
  }
  postMessage(request: { content: string }) {
    this.requests.push(request);
    this.onRequest(this, request);
  }
}

const echo = (worker: FakeWorker, request: { content: string }) =>
  queueMicrotask(() => worker.emit('message', { ok: true, html: request.content }));
const never = () => undefined;

function compilerOver(...behaviours: ConstructorParameters<typeof FakeWorker>[0][]) {
  const workers = behaviours.map(behaviour => new FakeWorker(behaviour));
  const create = vi.fn(() => workers[create.mock.calls.length - 1] as unknown as CompileWorker);
  return { workers, create, compiler: new ArtifactCompiler(create, 1000) };
}

afterEach(() => vi.useRealTimers());

describe('ArtifactCompiler', () => {
  it('starts one worker on first use and compiles the same content once', async () => {
    const { compiler, create, workers } = compilerOver(echo);
    expect(create).not.toHaveBeenCalled();

    const first = await compiler.compile(react('a'));
    await compiler.compile(react('a'));
    await compiler.compile(react('b'));
    await compiler.compile({ type: 'recharts', content: 'a' });

    expect(first).toEqual({ ok: true, html: 'a' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(workers[0].unref).toHaveBeenCalled();
    expect(workers[0].requests).toHaveLength(3);
  });

  it('forgets the least recently used result past its limit', async () => {
    const { compiler, workers } = compilerOver(echo);
    for (let index = 0; index < 50; index++) await compiler.compile(react(String(index)));
    await compiler.compile(react('0'));
    await compiler.compile(react('one more'));
    expect(workers[0].requests).toHaveLength(51);

    await compiler.compile(react('0'));
    expect(workers[0].requests).toHaveLength(51);
    await compiler.compile(react('1'));
    expect(workers[0].requests).toHaveLength(52);
  });

  it('gives up after the time limit, and tries the same content again in a fresh worker', async () => {
    vi.useFakeTimers();
    const { compiler, workers } = compilerOver(never, echo);
    const stuck = compiler.compile(react('a'));
    await vi.advanceTimersByTimeAsync(1000);

    await expect(stuck).resolves.toMatchObject({ ok: false, kind: 'timeout' });
    expect(workers[0].terminate).toHaveBeenCalled();
    await expect(compiler.compile(react('a'))).resolves.toEqual({ ok: true, html: 'a' });
  });

  it('turns a crash into a result, and ignores the dead worker after that', async () => {
    const { compiler, workers } = compilerOver(
      worker => queueMicrotask(() => worker.emit('error', new Error('out of memory'))),
      (worker, request) =>
        queueMicrotask(() => {
          workers[0].emit('exit', 1);
          worker.emit('message', { ok: true, html: request.content });
        })
    );

    await expect(compiler.compile(react('a'))).resolves.toEqual({
      ok: false,
      kind: 'compile',
      message: 'out of memory',
    });
    await expect(compiler.compile(react('a'))).resolves.toEqual({ ok: true, html: 'a' });
  });

  it('refuses a malformed request without starting a worker', async () => {
    const { compiler, create } = compilerOver(echo);
    await expect(compiler.compile({ type: 'html', content: '<p>' })).resolves.toMatchObject({ ok: false });
    await expect(compiler.compile(undefined)).resolves.toMatchObject({ ok: false });
    expect(create).not.toHaveBeenCalled();
  });

  // A fake cannot show this: a real worker stops answering if its own listeners are disturbed.
  it('gets an answer from a real worker every time, not only the first', async () => {
    const worker = new Worker(
      `const { parentPort } = require('node:worker_threads');
       parentPort.on('message', request => parentPort.postMessage({ ok: true, html: request.content }));`,
      { eval: true }
    );
    const compiler = new ArtifactCompiler(() => worker, 5000);
    try {
      for (const content of ['a', 'b', 'c']) {
        await expect(compiler.compile(react(content))).resolves.toEqual({ ok: true, html: content });
      }
    } finally {
      await worker.terminate();
    }
  });
});
