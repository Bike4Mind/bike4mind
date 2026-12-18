import { describe, expect, it, vi } from 'vitest';
import type { ProviderKeyProbeTarget } from '../registry';
import { clock, makeContext } from './__fixtures__/context';
import { createProviderKeyProbe, isKeyCheckedBackend, KEY_CHECKED_BACKENDS, PROVIDER_KEY_CHECKS } from './providerKey';

const SECRET = 'sk-live-should-never-surface';

const run = (check: ProviderKeyProbeTarget['check'] | null, nowMs: () => number = clock(0, 120)) =>
  createProviderKeyProbe('openai').run(makeContext({ providerKeys: check ? { check } : null, nowMs }));

const status = (code: number) => async () => ({ status: code });

describe('provider key probe', () => {
  it('is an admin-tier partial-impact probe on the provider row', () => {
    expect(createProviderKeyProbe('openai')).toMatchObject({
      key: 'provider.openai',
      componentKey: 'provider-openai',
      tier: 'admin',
      intervalSec: 240,
      hysteresis: { fail: 2, recover: 2 },
      failImpact: 'partial',
    });
  });

  it('passes the backend and the abort signal to the target', async () => {
    const check = vi.fn(status(200));
    const signal = new AbortController().signal;
    await createProviderKeyProbe('anthropic').run(makeContext({ providerKeys: { check }, signal }));
    expect(check).toHaveBeenCalledWith('anthropic', signal);
  });

  it.each([
    [200, 'ok', undefined],
    [401, 'fail', 'key_rejected'],
    [403, 'fail', 'key_rejected'],
    [429, 'degraded', 'rate_limited'],
    [503, 'degraded', 'http_503'],
    [404, 'fail', 'http_404'],
  ])('maps HTTP %i to %s', async (code, outcome, errorClass) => {
    const result = await run(status(code));
    expect(result).toMatchObject({ outcome, statusCode: code, latencyMs: 120 });
    expect(result.errorClass).toBe(errorClass);
  });

  it('reads a slow success as degraded', async () => {
    expect((await run(status(200), clock(0, 3_001))).outcome).toBe('degraded');
  });

  it('skips when the environment has no target or no key is set', async () => {
    expect(await run(null)).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
    expect(await run(async () => null)).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
  });

  it('skips on access denied, since the role grant says nothing about the provider', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    expect(
      await run(async () => {
        throw denied;
      })
    ).toEqual({ outcome: 'skipped', errorClass: 'not_authorized' });
  });

  it.each([
    ['UnrecognizedClientException', 'fail', 'key_rejected'],
    ['InvalidSignatureException', 'fail', 'key_rejected'],
    ['ExpiredTokenException', 'fail', 'key_rejected'],
    ['ThrottlingException', 'degraded', 'rate_limited'],
    ['ServiceUnavailableException', 'degraded', 'vendor_error'],
  ])('reads an SDK %s carrying a 403 as %s %s, not a not-authorized skip', async (name, outcome, errorClass) => {
    const result = await run(async () => {
      throw Object.assign(new Error(`rejected ${SECRET}`), { name, $metadata: { httpStatusCode: 403 } });
    });
    expect(result).toMatchObject({ outcome, errorClass });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it.each([
    ['AbortError', 'timeout'],
    ['TypeError', 'network'],
  ])('reads a thrown %s as degraded %s', async (name, errorClass) => {
    const result = await run(async () => {
      throw Object.assign(new Error(`connect failed for ${SECRET}`), { name });
    });
    expect(result).toMatchObject({ outcome: 'degraded', errorClass });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('never puts the key in any result field', async () => {
    for (const code of [200, 401, 429, 500, 418]) {
      expect(JSON.stringify(await run(status(code)))).not.toContain(SECRET);
    }
  });

  it('sends every key in a header and never in the URL', () => {
    for (const [backend, entry] of Object.entries(PROVIDER_KEY_CHECKS)) {
      expect(entry.url, backend).not.toContain(SECRET);
      expect(new URL(entry.url).search, backend).toBe('');
      expect(
        Object.values(entry.headers(SECRET)).some(value => value.includes(SECRET)),
        backend
      ).toBe(true);
    }
  });

  it('reads a BFL malformed-key 422 as a rejected key, and a 422 elsewhere as a refused check', async () => {
    const ctx = (code: number) => makeContext({ providerKeys: { check: status(code) }, nowMs: clock(0, 120) });
    expect(await createProviderKeyProbe('bfl').run(ctx(422))).toMatchObject({
      outcome: 'fail',
      errorClass: 'key_rejected',
    });
    expect(await createProviderKeyProbe('bfl').run(ctx(403))).toMatchObject({
      outcome: 'fail',
      errorClass: 'key_rejected',
    });
    expect(await createProviderKeyProbe('openai').run(ctx(422))).toMatchObject({
      outcome: 'fail',
      errorClass: 'http_422',
    });
  });

  it('checks bedrock without a key entry', () => {
    expect(KEY_CHECKED_BACKENDS).toContain('bedrock');
    expect(PROVIDER_KEY_CHECKS.bedrock).toBeUndefined();
    expect(isKeyCheckedBackend('bedrock')).toBe(true);
    expect(isKeyCheckedBackend('unknown')).toBe(false);
  });
});
