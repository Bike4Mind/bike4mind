import { describe, expect, it } from 'vitest';
import { observeImageProviderUsage, sanitizeImageProviderUsage } from './imageProviderUsage';

const observe = (usage?: unknown) => observeImageProviderUsage({ usage }, 'generate', 'attempt-1', 'gpt-image-2');
describe('native image usage observations', () => {
  it('preserves reported zero and unknown partitions without inferring image tokens', () => {
    const value = observe({
      input_tokens: 0,
      output_tokens: 4,
      total_tokens: 4,
      input_tokens_details: { text_tokens: 0, image_tokens: 0 },
    });
    expect(value.input).toEqual({ status: 'reported', value: 0 });
    expect(value.outputImage).toEqual({ status: 'not_reported' });
    expect(value.issues).toEqual([]);
    expect(value).toMatchObject({ api: 'images', requestedModel: 'gpt-image-2', modelSource: 'request' });
  });
  it.each([null, [], 'secret'])('reports an invalid envelope without copying it', usage => {
    expect(observe(usage).issues).toContain('usage_invalid');
    expect(JSON.stringify(observe(usage))).not.toContain('secret');
  });
  it('distinguishes missing and invalid counters, with bounded mismatch reasons', () => {
    expect(observe().issues).toEqual(['usage_missing']);
    const value = observe({
      input_tokens: 6,
      output_tokens: 5,
      total_tokens: 12,
      input_tokens_details: { text_tokens: 1, image_tokens: 1 },
      output_tokens_details: { text_tokens: -1, image_tokens: 'secret' },
    });
    expect(value.issues).toEqual(['counter_invalid', 'input_partition_mismatch', 'total_mismatch']);
    expect(value.outputText).toEqual({ status: 'invalid' });
    expect(JSON.stringify(value)).not.toContain('secret');
  });
  it.each([NaN, Infinity, -1, 1.1, Number.MAX_SAFE_INTEGER + 1])('rejects unsafe counters %s', value => {
    expect(observe({ input_tokens: value }).input).toEqual({ status: 'invalid' });
  });
  it('replaces malformed optional metadata with an explicit unknown capture', () => {
    expect(sanitizeImageProviderUsage({ ...observe(), prompt: 'secret' })).toMatchObject({
      method: 'unknown',
      issues: ['capture_invalid'],
    });
    expect(sanitizeImageProviderUsage(observe())).toEqual(observe());
  });
});
