import { describe, expect, it, vi } from 'vitest';
import { completionsHealthProbe } from './completionsHealth';
import { clock, makeContext, textResponse } from './__fixtures__/context';

describe('completions.health', () => {
  it('is skipped without a resolved URL', async () => {
    expect((await completionsHealthProbe.run(makeContext({ chatCompletionBaseUrl: null }))).outcome).toBe('skipped');
  });

  it.each([
    ['https://chat.example.test', 'https://chat.example.test/health'],
    ['https://chat.example.test///', 'https://chat.example.test/health'],
  ])('appends /health to %s', async (base, expected) => {
    const fetchMock = vi.fn(async () => textResponse('ok'));
    const result = await completionsHealthProbe.run(
      makeContext({ fetch: fetchMock as never, chatCompletionBaseUrl: base, nowMs: clock(0, 40) })
    );
    expect(fetchMock).toHaveBeenCalledWith(expected, expect.anything());
    expect(result).toMatchObject({ outcome: 'ok', latencyMs: 40, statusCode: 200 });
  });

  it.each([
    ['non-200', async () => textResponse('', 500), 'http_500'],
    ['network error', async () => Promise.reject(new Error('refused')), 'network'],
  ])('fails on %s', async (_name, impl, errorClass) => {
    const result = await completionsHealthProbe.run(makeContext({ fetch: vi.fn(impl) as never }));
    expect(result).toMatchObject({ outcome: 'fail', errorClass });
  });

  it('passes the signal and returns a fail on abort', async () => {
    const signal = new AbortController().signal;
    const fetchMock = vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const result = await completionsHealthProbe.run(makeContext({ fetch: fetchMock as never, signal }));
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
  });
});
