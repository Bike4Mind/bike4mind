import { describe, expect, it } from 'vitest';
import { OpenAiNativeUsageCapture } from './openaiNativeUsageCapture';
import { mergeOpenAiNativeUsageObservations, type OpenAiFrozenRateContextInput } from '@bike4mind/common';

const capability = {
  version: 1 as const,
  provider: 'openai' as const,
  endpoint: 'https://api.openai.com/v1' as const,
  api: 'responses' as const,
  policy: 'explicit-cache-write-v1' as const,
  contractId: 'test-contract',
  chatWriteDefault: 'unknown' as const,
};
const rateContext = (): OpenAiFrozenRateContextInput => ({
  version: 1,
  units: 'usd_per_token',
  capability,
  wireModel: 'test-model',
  allowedReturnedModels: ['test-model-snapshot'],
  identityContractId: 'test-identity',
  priceSourceId: 'test-rates',
  capturedAt: '2026-01-01T00:00:00Z',
  effectiveAt: '2026-01-01T00:00:00Z',
  serviceTiers: [
    {
      serviceTier: 'standard',
      contextTiers: [
        { maxInputTokens: 1000, rates: { input: 1e-6, output: 2e-6, cachedRead: 0, write30m: 3e-6, write12h: 4e-6 } },
      ],
    },
  ],
});
const response = (write: unknown = 20) => ({
  model: 'test-model-snapshot',
  service_tier: 'standard',
  usage: {
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: {
      cached_tokens: 30,
      cache_write_tokens: write,
      cache_write_tokens_details: { ttl_30m_tokens: 5, ttl_12h_tokens: 15 },
    },
  },
});
function collect(
  envelope: unknown,
  context?: ConstructorParameters<typeof OpenAiNativeUsageCapture>[0],
  url = 'https://api.openai.com/v1'
) {
  const capture = new OpenAiNativeUsageCapture(context);
  capture.terminal(capture.begin('attempt', url, 'test-model'), envelope, 'completed');
  return capture.snapshot()!;
}

describe('native OpenAI usage capture', () => {
  it('retains raw numeric evidence without admitting an unknown contract', () => {
    const receipt = collect(response());
    expect(receipt.attempts[0]).toMatchObject({
      contractStatus: 'unsupported',
      partitionStatus: 'unknown',
      returnedModel: 'test-model-snapshot',
      actualServiceTier: 'standard',
      cacheWrites: { value: 20, provenance: 'reported' },
      writes30m: { value: 5 },
      writes12h: { value: 15 },
      rateBinding: { status: 'unresolved', reason: 'unsupported_contract' },
    });
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.attempts[0])).toBe(true);
  });
  it.each([0, undefined, -1, NaN, Infinity, '20', Number.MAX_SAFE_INTEGER + 1])(
    'distinguishes counter state for %s',
    value => {
      const envelope = response();
      envelope.usage.input_tokens_details.cache_write_tokens = value;
      expect(collect(envelope).attempts[0].cacheWrites).toEqual(
        value === undefined
          ? { provenance: 'not_reported' }
          : value === 0
            ? { provenance: 'reported', value: 0 }
            : { provenance: 'invalid' }
      );
    }
  );
  it('does not retain observations from compatible endpoints', () => {
    expect(collect(response(), { capability }, 'https://example.invalid/v1').attempts[0]).toMatchObject({
      endpoint: 'unsupported',
      contractStatus: 'unsupported',
      cacheWrites: { provenance: 'not_reported' },
    });
  });
  it('binds only explicit immutable rate context with matching wire identity', () => {
    const rates = rateContext();
    const capture = new OpenAiNativeUsageCapture({ capability, rates });
    const id = capture.begin('attempt', 'https://api.openai.com/v1', 'test-model');
    rates.serviceTiers[0].contextTiers[0].rates.input = 99;
    capture.terminal(id, response(), 'completed');
    expect(capture.snapshot()!.attempts[0].rateBinding).toMatchObject({
      status: 'resolved',
      rates: { input: 1e-6, cachedRead: 0 },
    });
  });
  it('does not bind a rate context for another requested model', () => {
    const rates = rateContext();
    rates.wireModel = 'other-model';
    expect(collect(response(), { capability, rates }).attempts[0].rateBinding.status).toBe('unresolved');
  });
  it('keeps aggregate writes distinct from a complete retention partition', () => {
    const envelope = response();
    delete (envelope.usage.input_tokens_details as { cache_write_tokens_details?: unknown }).cache_write_tokens_details;
    expect(collect(envelope, { capability, rates: rateContext() }).attempts[0]).toMatchObject({
      partitionStatus: 'aggregate_writes_only',
      rateBinding: { status: 'unresolved' },
      writes30m: { provenance: 'not_reported' },
    });
  });
  it('retains invalid-context status without throwing', () => {
    expect(
      collect(response(), { capability: { ...capability, endpoint: 'bad' } as never }).attempts[0].contractStatus
    ).toBe('invalid_context');
  });
  it('bounds app-visible attempts and explicitly marks overflow', () => {
    const capture = new OpenAiNativeUsageCapture();
    for (let i = 0; i < 40; i++) capture.begin(`attempt-${i}`, 'https://api.openai.com/v1', 'test-model');
    expect(capture.snapshot()).toMatchObject({ truncated: true, attempts: expect.any(Array) });
    expect(capture.snapshot()!.attempts).toHaveLength(32);
  });
  it('deduplicates cumulative frames and terminal upgrades without losing earlier attempts', () => {
    const capture = new OpenAiNativeUsageCapture();
    const id = capture.begin('attempt', 'https://api.openai.com/v1', 'test-model');
    const pending = capture.snapshot();
    capture.terminal(id, response(), 'completed');
    const completed = capture.snapshot();
    const merged = mergeOpenAiNativeUsageObservations(
      mergeOpenAiNativeUsageObservations(undefined, pending),
      completed
    );
    expect(mergeOpenAiNativeUsageObservations(merged, completed).attempts).toHaveLength(1);
    expect(merged).toMatchObject({ invalidCapture: false, attempts: [{ terminalStatus: 'completed' }] });
  });
  it('flags malformed metadata and hostile getters without rejecting financial rows', () => {
    expect(mergeOpenAiNativeUsageObservations(undefined, { attempts: ['bad'] })).toMatchObject({
      invalidCapture: true,
      attempts: [],
    });
    const hostile = {
      get version() {
        throw new Error('bad getter');
      },
    };
    expect(mergeOpenAiNativeUsageObservations(undefined, hostile)).toMatchObject({ invalidCapture: true });
  });
  it('keeps a terminal receipt when a later error closes the transport', () => {
    const capture = new OpenAiNativeUsageCapture();
    const id = capture.begin('attempt', 'https://api.openai.com/v1', 'test-model');
    capture.terminal(id, response(), 'completed');
    capture.failed();
    expect(capture.snapshot()!.attempts[0].terminalStatus).toBe('completed');
  });
});
