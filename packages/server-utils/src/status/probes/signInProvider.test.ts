import { describe, expect, it, vi } from 'vitest';
import { signInProviderProbe } from './signInProvider';
import { clock, jsonResponse, makeContext, textResponse } from './__fixtures__/context';

const URL = 'https://app.example.test/.well-known/openid-configuration';
const DOC = {
  issuer: 'https://app.example.test',
  authorization_endpoint: 'https://app.example.test/oauth/authorize',
  token_endpoint: 'https://app.example.test/api/oauth/token',
  jwks_uri: 'https://app.example.test/api/oauth/jwks',
};
const runWith = (impl: () => Promise<Response>, overrides = {}) =>
  signInProviderProbe.run(makeContext({ fetch: vi.fn(impl) as never, oidcDiscoveryUrl: URL, ...overrides }));

describe('sign-in provider probe', () => {
  it('is a public major probe on the sign-in provider row', () => {
    expect(signInProviderProbe).toMatchObject({
      key: 'oauth.issuer',
      componentKey: 'sign-in-provider',
      tier: 'public',
      failImpact: 'major',
    });
  });

  it('skips without a discovery address', async () => {
    expect(await signInProviderProbe.run(makeContext())).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
  });

  it('ok on a complete document, degraded when slow', async () => {
    expect(await runWith(async () => jsonResponse(DOC), { nowMs: clock(0, 50) })).toMatchObject({
      outcome: 'ok',
      latencyMs: 50,
    });
    expect(await runWith(async () => jsonResponse(DOC), { nowMs: clock(0, 5_000) })).toMatchObject({
      outcome: 'degraded',
    });
  });

  it('fails on a non-200, an incomplete document or a network error', async () => {
    expect(await runWith(async () => textResponse('', 503))).toMatchObject({ outcome: 'fail', errorClass: 'http_503' });
    expect(await runWith(async () => jsonResponse({ issuer: 'x' }))).toMatchObject({
      outcome: 'fail',
      errorClass: 'bad_body',
    });
    expect(
      await runWith(async () => {
        throw new TypeError('fetch failed');
      })
    ).toMatchObject({ outcome: 'fail', errorClass: 'network' });
  });
});
