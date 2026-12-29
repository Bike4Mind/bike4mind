import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveToolSteps } from './liveToolSteps';
import { LiveTurnProgressReporter } from './liveTurnProgress';
import { DEAD_STREAM_AFTER_MS, TurnProgress } from './turnProgress';

const TERMS = { autoRetry: true, freeRetry: true };

describe('LiveTurnProgressReporter', () => {
  let progress: TurnProgress;
  let steps: LiveToolSteps;
  let requestFrame: ReturnType<typeof vi.fn<() => void>>;
  let reporter: LiveTurnProgressReporter;

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    progress = new TurnProgress(0);
    steps = new LiveToolSteps();
    requestFrame = vi.fn<() => void>();
    reporter = new LiveTurnProgressReporter(progress, steps, () => TERMS, requestFrame);
    progress.startAttempt();
    reporter.startAttempt();
    requestFrame.mockClear();
    return () => void vi.useRealTimers();
  });

  const event = (kind: 'bytes' | 'event' | 'thinking' | 'tool_call') => {
    progress.recordEvent(kind);
    reporter.onEvent(kind);
  };

  it('asks for one frame per change, not one per event', () => {
    for (let i = 0; i < 50; i++) event('bytes');
    expect(requestFrame).not.toHaveBeenCalled();
    for (let i = 0; i < 50; i++) event('thinking');
    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect(reporter.toFrame()).toEqual({ phase: 'thinking' });
  });

  it('reports running tools, then the wait for the model to read their results', () => {
    const toolsUsed: { name: string; id: string; arguments: string; success?: boolean }[] = [
      { name: 'web_search', id: 'a', arguments: '{"query":"private"}' },
    ];
    event('tool_call');
    steps.observe({ toolsUsed });
    expect(reporter.toFrame()).toEqual({ phase: 'tool_call', tools: { running: 1, name: 'web_search' } });
    toolsUsed.push({ name: 'web_fetch', id: 'b', arguments: '{}' });
    expect(reporter.toFrame()).toEqual({ phase: 'tool_call', tools: { running: 2 } });

    toolsUsed.forEach(call => (call.success = true));
    event('bytes');
    expect(reporter.toFrame()).toEqual({ phase: 'tool_call', readingResults: true });
    event('thinking');
    expect(reporter.toFrame()).toEqual({ phase: 'thinking' });
  });

  it('reports a dead stream once, and clears it when the model is heard again', () => {
    event('bytes');
    vi.advanceTimersByTime(DEAD_STREAM_AFTER_MS - 1);
    reporter.update();
    expect(requestFrame).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    reporter.update();
    reporter.update();
    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect(reporter.toFrame().stalled).toEqual(TERMS);
    event('bytes');
    expect(reporter.toFrame()).toEqual({ phase: 'waiting_for_model' });
  });

  it.each([
    ['the provider reports no keepalives', () => event('thinking')],
    ['a tool is running', () => (event('bytes'), event('tool_call'))],
    ['the model is done', () => (event('bytes'), progress.markModelDone())],
    ['the attempt already failed', () => (event('bytes'), progress.endAttempt())],
    ['a fallback without keepalives took over', () => (event('bytes'), progress.startAttempt())],
  ])('never calls the stream dead when %s', (_name, arrange) => {
    arrange();
    vi.advanceTimersByTime(DEAD_STREAM_AFTER_MS * 5);
    expect(reporter.toFrame().stalled).toBeUndefined();
  });
});
