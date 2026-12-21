import { describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));

import {
  fetchProviderConversation,
  PROVIDER_CONVERSATION_TIMEOUT_MS,
  providerBilledSpan,
} from './providerConversation';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const RECORD = {
  conversation_id: 'conv_1',
  agent_id: 'agent_1',
  status: 'done',
  metadata: { start_time_unix_secs: 1_800_000_000, call_duration_secs: 180 },
};

describe('fetchProviderConversation', () => {
  it("reads the conversation's status, start and recorded duration", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(RECORD));

    const lookup = await fetchProviderConversation('key', 'conv_1', { fetchImpl });

    expect(lookup).toEqual({
      kind: 'found',
      conversation: { status: 'done', startedAt: new Date(1_800_000_000_000), durationSeconds: 180 },
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.elevenlabs.io/v1/convai/conversations/conv_1',
      expect.objectContaining({ method: 'GET', headers: { 'xi-api-key': 'key' } })
    );
  });

  it('is unavailable on an error status, a failed request, or a body of the wrong shape', async () => {
    const notFound = await fetchProviderConversation('key', 'conv_1', {
      fetchImpl: vi.fn().mockResolvedValue(json({}, 404)),
    });
    expect(notFound).toEqual({ kind: 'unavailable', reason: 'status 404' });

    const failed = await fetchProviderConversation('key', 'conv_1', {
      fetchImpl: vi.fn().mockRejectedValue(new DOMException('timed out', 'TimeoutError')),
    });
    expect(failed).toEqual({ kind: 'unavailable', reason: 'TimeoutError' });

    const malformed = await fetchProviderConversation('key', 'conv_1', {
      fetchImpl: vi.fn().mockResolvedValue(json({ ...RECORD, metadata: {} })),
    });
    expect(malformed).toEqual({ kind: 'unavailable', reason: 'unexpected response shape' });
  });

  it('rejects a record for a different conversation than the one asked for', async () => {
    const lookup = await fetchProviderConversation('key', 'conv_1', {
      fetchImpl: vi.fn().mockResolvedValue(json({ ...RECORD, conversation_id: 'conv_2' })),
    });

    expect(lookup).toEqual({ kind: 'unavailable', reason: 'conversation id mismatch' });
  });

  it('sends the key to the fixed conversations URL, bounded by the default timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(RECORD));

    await fetchProviderConversation('key', 'conv/1?x', { fetchImpl });

    expect(PROVIDER_CONVERSATION_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    expect(timeout).toHaveBeenCalledWith(PROVIDER_CONVERSATION_TIMEOUT_MS);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.elevenlabs.io/v1/convai/conversations/conv%2F1%3Fx');
    expect(init?.headers).toEqual({ 'xi-api-key': 'key' });
    expect(init?.signal).toBe(timeout.mock.results[0].value);
    timeout.mockRestore();
  });

  it('times the request out', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );

    const lookup = await fetchProviderConversation('key', 'conv_1', { fetchImpl, timeoutMs: 10 });

    expect(lookup).toEqual({ kind: 'unavailable', reason: 'TimeoutError' });
  });
});

describe('providerBilledSpan', () => {
  const startedAt = new Date('2026-12-19T12:00:00Z');
  const now = new Date('2026-12-19T12:04:00Z');

  it('bills the recorded duration of a finished conversation', () => {
    for (const status of ['done', 'processing', 'failed'] as const) {
      expect(providerBilledSpan({ status, startedAt, durationSeconds: 95 }, now)).toEqual({ startedAt, seconds: 95 });
    }
  });

  it('bills a running conversation from its recorded start to now', () => {
    expect(providerBilledSpan({ status: 'in-progress', startedAt, durationSeconds: 30 }, now)).toEqual({
      startedAt,
      seconds: 240,
    });
  });

  it('cannot decide a conversation the provider has not seen start', () => {
    expect(providerBilledSpan({ status: 'initiated', startedAt, durationSeconds: 0 }, now)).toBeNull();
  });
});
