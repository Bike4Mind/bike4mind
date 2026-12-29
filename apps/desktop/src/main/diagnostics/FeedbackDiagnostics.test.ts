import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEEDBACK_DIAGNOSTICS_LIMITS, parseFeedbackDiagnostics } from '@bike4mind/common';
import type { ReportedError } from '@shared/feedback';
import { contextEntry, FeedbackDiagnostics, PROVIDER_TIMEOUT_MS } from './FeedbackDiagnostics';
import { createDiagnosticsRedactor } from './redaction';

const NOW = 1_700_000_000_000;

function build(overrides: Partial<ConstructorParameters<typeof FeedbackDiagnostics>[0]> = {}) {
  const warn = vi.fn();
  const diagnostics = new FeedbackDiagnostics({
    redact: createDiagnosticsRedactor({ home: '/Users/jo', appRoots: [] }),
    appFacts: () => [
      ['app_version', '1.8.0'],
      ['channel', 'stable'],
      ['os', 'macOS 15.2 arm64'],
    ],
    warn,
    ...overrides,
  });
  return { diagnostics, warn };
}

const spawnError = (message = 'could not start in /Users/jo/p'): ReportedError => ({
  kind: 'app_error',
  message,
  source: 'spawn',
});

const chat = (model: string, engine?: string) => ({
  summary: () => ({ model, ...(engine ? { engine } : {}) }),
  hostedEngine: async () => 'anthropic',
});

const messages = (entries: readonly { message?: string }[]) => entries.map(entry => entry.message);

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

describe('error buffer', () => {
  it('keeps the newest 20 errors, oldest first, redacted when recorded', async () => {
    const { diagnostics } = build();
    for (let index = 0; index < 25; index++)
      diagnostics.recordShownError(spawnError(`failure ${index} in /Users/jo/p`));
    const errors = (await diagnostics.collect({})).filter(entry => entry.kind === 'app_error');
    expect(errors).toHaveLength(20);
    expect(errors[0]?.message).toBe('spawn error: failure 5 in ~/p');
    expect(errors.at(-1)?.message).toBe('spawn error: failure 24 in ~/p');
  });

  it('records an error shown again once, at its newest time', async () => {
    const { diagnostics } = build();
    diagnostics.recordShownError(spawnError('first'));
    diagnostics.recordShownError(spawnError('second'));
    vi.setSystemTime(NOW + 5000);
    diagnostics.recordShownError(spawnError('first'));
    const errors = (await diagnostics.collect({})).filter(entry => entry.kind === 'app_error');
    expect(errors.map(entry => [entry.message, entry.at])).toEqual([
      ['spawn error: second', NOW],
      ['spawn error: first', NOW + 5000],
    ]);
  });

  it('records a failed request as method, route template, status and request id', async () => {
    const { diagnostics } = build();
    diagnostics.recordFailedRequest({
      method: 'post',
      url: '/api/sessions/65f1a2b3c4d5e6f708192a3b?q=secret',
      status: 502,
      requestId: 'req-1',
    });
    diagnostics.recordFailedRequest({ method: 'GET', url: '/api/x', requestId: 'not an id "text"' });
    expect((await diagnostics.collect({})).slice(0, 2)).toEqual([
      {
        kind: 'failed_request',
        at: NOW,
        method: 'POST',
        route: '/api/sessions/:redacted',
        status: 502,
        requestId: 'req-1',
      },
      { kind: 'failed_request', at: NOW, method: 'GET', route: '/api/x' },
    ]);
  });

  it('maps an uncaught renderer error and an unhandled rejection to their kinds', async () => {
    const { diagnostics } = build();
    diagnostics.recordRendererError({ kind: 'error', name: 'TypeError', message: 'x is not a function' });
    diagnostics.recordRendererError({ kind: 'unhandledrejection', name: 'Error', message: 'lost' });
    expect((await diagnostics.collect({})).slice(0, 2)).toEqual([
      { kind: 'app_error', at: NOW, message: 'TypeError: x is not a function' },
      { kind: 'unhandled_rejection', at: NOW, message: 'Error: lost' },
    ]);
  });

  it.each([
    ['nothing', undefined],
    ['a string', 'boom'],
    ['another kind', { ...spawnError(), kind: 'context' }],
    ['an unknown source', { ...spawnError(), source: 'my secret chat' }],
    ['no message', { ...spawnError(), message: '  ' }],
    ['a non-string message', { ...spawnError(), message: { text: 'x' } }],
  ])('drops shown errors that are malformed: %s', async (_label, input) => {
    const { diagnostics } = build();
    diagnostics.recordShownError(input);
    expect((await diagnostics.collect({})).every(entry => entry.kind === 'context')).toBe(true);
  });
});

describe('collect', () => {
  it('lists errors oldest first with the reported one last, then the context', async () => {
    const { diagnostics } = build({});
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    diagnostics.recordShownError(spawnError('reported'));
    vi.setSystemTime(NOW + 1000);
    diagnostics.recordShownError(spawnError('later'));
    const entries = await diagnostics.collect({ sessionId: 's1', reportedError: spawnError('reported') });
    expect(messages(entries)).toEqual([
      'spawn error: later',
      'spawn error: reported',
      'app_version: 1.8.0',
      'channel: stable',
      'os: macOS 15.2 arm64',
      'model: claude-opus-5-5',
      'engine: anthropic',
    ]);
    expect(entries[1]?.at).toBe(NOW);
  });

  it('keeps the reported error when the buffer is full and does not hold it', async () => {
    const { diagnostics } = build();
    for (let index = 0; index < 20; index++) diagnostics.recordShownError(spawnError(`failure ${index}`));
    const entries = await diagnostics.collect({ reportedError: spawnError('Bearer abcdefgh1') });
    const errors = entries.filter(entry => entry.kind !== 'context');
    expect(errors).toHaveLength(20);
    expect(errors[0]?.message).toBe('spawn error: failure 1');
    expect(errors.at(-1)?.message).toBe('spawn error: Bearer [redacted]');
  });

  it('returns what the server will store: parsing it again changes nothing', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    for (let index = 0; index < 20; index++) diagnostics.recordShownError(spawnError(`${index} ${'x '.repeat(300)}`));
    const unregister = diagnostics.registerProvider('anthropic', () =>
      Array.from({ length: 12 }, (_, index) => contextEntry('extra', String(index)))
    );
    const entries = await diagnostics.collect({ sessionId: 's1' });
    unregister();
    expect(entries).toHaveLength(FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries);
    expect(entries.filter(entry => entry.kind === 'context')).toHaveLength(10);
    expect(messages(entries)).toContain('app_version: 1.8.0');
    expect(parseFeedbackDiagnostics(JSON.parse(JSON.stringify(entries)))).toEqual(entries);
  });

  it('has only context lines when nothing has gone wrong, and no chat lines without a chat', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    expect(messages(await diagnostics.collect({}))).toEqual([
      'app_version: 1.8.0',
      'channel: stable',
      'os: macOS 15.2 arm64',
    ]);
  });
});

describe('the open chat', () => {
  it('names the engine a local model runs on, with a model path cut to its file name', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('local:llama-server:/Users/someone/models/llama.gguf', 'local-llama-server'));
    const lines = messages(await diagnostics.collect({ sessionId: 's1' }));
    expect(lines).toContain('model: local:llama-server:llama.gguf');
    expect(lines).toContain('engine: local-llama-server');
  });

  it('keeps a long model id and says which model was selected when another one answered', async () => {
    const { diagnostics } = build();
    const long = 'us-anthropic-claude-opus-5-5-20261001-v1-0-with-a-long-suffix';
    diagnostics.setChatSource({
      summary: () => ({ model: 'gpt-5-5', lastModel: long }),
      hostedEngine: async () => null,
    });
    expect(messages(await diagnostics.collect({ sessionId: 's1' }))).toContain(`model: ${long} (selected: gpt-5-5)`);
  });

  it('falls back to the model the window names for a chat on a host main does not list', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource({
      summary: () => null,
      hostedEngine: async model => (model === 'gpt-5-5' ? 'openai' : null),
    });
    const lines = messages(await diagnostics.collect({ sessionId: 'remote', model: 'gpt-5-5' }));
    expect(lines).toEqual(expect.arrayContaining(['model: gpt-5-5', 'engine: openai']));
    const none = messages(await diagnostics.collect({ sessionId: 'remote', model: { not: 'text' } }));
    expect(none.some(line => line?.startsWith('model'))).toBe(false);
  });

  it.each([
    ['cannot be read', () => Promise.reject(new Error('offline'))],
    ['is slow', () => new Promise<string>(() => undefined)],
    ['does not list the model', async () => null],
  ])('says hosted when the catalog %s', async (_label, hostedEngine) => {
    const { diagnostics } = build();
    diagnostics.setChatSource({ summary: () => ({ model: 'gpt-5-5' }), hostedEngine });
    const pending = diagnostics.collect({ sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    expect(messages(await pending)).toEqual(expect.arrayContaining(['model: gpt-5-5', 'engine: hosted']));
  });
});

describe('engine providers', () => {
  it('adds the lines of the engine that owns the open chat only, redacted', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    const other = vi.fn(() => []);
    diagnostics.registerProvider('codex', other);
    diagnostics.registerProvider('anthropic', async ({ sessionId }) => [
      contextEntry('cli_version', '2.1 at /Users/jo/bin API_KEY=hunter2'),
      contextEntry('session', sessionId),
    ]);
    const lines = messages(await diagnostics.collect({ sessionId: 's1' }));
    expect(lines).toEqual(expect.arrayContaining(['cli_version: 2.1 at ~/bin API_KEY=[redacted]', 'session: s1']));
    expect(other).not.toHaveBeenCalled();
  });

  it('stops asking a provider once it is unregistered, without removing its replacement', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    const unregister = diagnostics.registerProvider('anthropic', () => [contextEntry('old', '1')]);
    diagnostics.registerProvider('anthropic', () => [contextEntry('new', '1')]);
    unregister();
    const lines = messages(await diagnostics.collect({ sessionId: 's1' }));
    expect(lines).toContain('new: 1');
    expect(lines).not.toContain('old: 1');
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('broken');
      },
    ],
    ['rejects', () => Promise.reject(new Error('broken'))],
    ['never answers', () => new Promise<never>(() => undefined)],
    ['returns junk', () => 'junk' as never],
  ])('skips a provider that %s and keeps the rest', async (_label, provider) => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    diagnostics.registerProvider('anthropic', provider);
    const pending = diagnostics.collect({ sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    expect(messages(await pending)).toContain('engine: anthropic');
  });

  it('cannot pass conversation fields through: only the message of a context entry is kept', async () => {
    const { diagnostics } = build();
    diagnostics.setChatSource(chat('claude-opus-5-5'));
    diagnostics.registerProvider('anthropic', () => [
      { ...contextEntry('plan', 'max'), route: '/api/secret', prompt: 'my prompt' } as never,
      { kind: 'app_error', at: NOW, message: 'my prompt' } as never,
    ]);
    const entries = await diagnostics.collect({ sessionId: 's1' });
    expect(entries.at(-1)).toEqual({ kind: 'context', at: NOW, message: 'plan: max' });
    expect(JSON.stringify(entries)).not.toContain('my prompt');
  });
});

describe('preview and payload', () => {
  it('sends the very list that was previewed, without errors that came later', async () => {
    const { diagnostics } = build();
    const request = { sessionId: 's1', reportedError: spawnError() };
    const preview = await diagnostics.preview(7, request);
    diagnostics.recordShownError(spawnError('arrived later'));
    expect(await diagnostics.forReport(7, { ...request })).toBe(preview);
  });

  it('collects afresh for another window, chat or error, and after release', async () => {
    const { diagnostics } = build();
    const preview = await diagnostics.preview(7, { sessionId: 's1' });
    expect(await diagnostics.forReport(8, { sessionId: 's1' })).not.toBe(preview);
    expect(await diagnostics.forReport(7, { sessionId: 's1' })).toBe(preview);
    expect(await diagnostics.forReport(7, { sessionId: 's2' })).not.toBe(preview);
    const reported = await diagnostics.preview(7, { sessionId: 's1' });
    expect(await diagnostics.forReport(7, { sessionId: 's1', reportedError: spawnError() })).not.toBe(reported);
    const released = await diagnostics.preview(7, { sessionId: 's1' });
    diagnostics.release(7);
    expect(await diagnostics.forReport(7, { sessionId: 's1' })).not.toBe(released);
  });

  it('answers with nothing, and warns, when collecting fails', async () => {
    const { diagnostics, warn } = build({
      redact: () => {
        throw new Error('broken');
      },
    });
    expect(await diagnostics.preview(7, {})).toEqual([]);
    expect(await diagnostics.forReport(7, {})).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });
});
