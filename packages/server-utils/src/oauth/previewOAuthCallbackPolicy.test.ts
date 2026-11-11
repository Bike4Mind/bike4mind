import { describe, expect, it } from 'vitest';
import { buildPreviewOAuthCallbackUri, resolvePreviewOAuthCallbackPolicy } from './previewOAuthCallbackPolicy';

const client = {
  clientId: 'b4m_sample_1234abcd',
  ownerUserId: '0123456789abcdef01234567',
  hostPrefix: 'sample-pr-',
  hostSuffix: '.apps.example.test',
  callbackPath: '/api/auth/callback/provider',
};
const enabled = { version: 1, enabled: true, clients: [client] };
const resolve = (value: unknown) => resolvePreviewOAuthCallbackPolicy(JSON.stringify(value), 'staging');

describe('preview OAuth callback policy', () => {
  it('enables exactly the configured synthetic client on staging', () => {
    const policy = resolve(enabled);
    expect(policy).toEqual(client);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(buildPreviewOAuthCallbackUri(policy!, '340')).toBe(
      'https://sample-pr-340.apps.example.test/api/auth/callback/provider'
    );
    expect(buildPreviewOAuthCallbackUri(policy!, '999999999999')).toBe(
      'https://sample-pr-999999999999.apps.example.test/api/auth/callback/provider'
    );
  });

  it.each([undefined, '', ' ', 'null', '{}', '[]', '{', 'not-configured', 'x'.repeat(4097)])(
    'denies unset, malformed, or oversized raw configuration case %#',
    raw => expect(resolvePreviewOAuthCallbackPolicy(raw, 'staging')).toBeNull()
  );

  it('enforces the raw size limit before parsing even otherwise valid JSON', () => {
    expect(resolvePreviewOAuthCallbackPolicy(' '.repeat(4096) + JSON.stringify(enabled), 'staging')).toBeNull();
  });

  it.each(['production', 'preview', 'local', '', 'STAGING', 'staging ', 'test'])('denies stage %j', stage => {
    expect(resolvePreviewOAuthCallbackPolicy(JSON.stringify(enabled), stage)).toBeNull();
  });

  it.each([
    { ...enabled, version: 2 },
    { ...enabled, version: '1' },
    { ...enabled, enabled: false },
    { ...enabled, enabled: 'true' },
    { version: 1, clients: [client] },
    { ...enabled, enabled: null },
    { ...enabled, clients: [] },
    { ...enabled, clients: null },
    { ...enabled, clients: [client, client] },
    { ...enabled, clients: [client, { ...client, clientId: 'b4m_other_1234abcd' }] },
    { ...enabled, fallback: client },
    { ...enabled, clients: [{ ...client, enabled: true }] },
  ])('denies an unrecognized or disabled policy envelope %j', value => {
    expect(resolve(value)).toBeNull();
  });

  it.each([
    { clientId: '' },
    { clientId: ' sample ' },
    { clientId: 'b4m_sample_1234ABCD' },
    { clientId: 'b4m__1234abcd' },
    { clientId: 'b4m_sample_1234abcd\n' },
    { ownerUserId: '' },
    { ownerUserId: 'owner' },
    { ownerUserId: '0123456789ABCDEF01234567' },
    { ownerUserId: ' 0123456789abcdef01234567' },
    { ownerUserId: null },
    { hostPrefix: '' },
    { hostPrefix: 'https://sample-pr-' },
    { hostPrefix: 'user@sample-pr-' },
    { hostPrefix: 'sample.pr-' },
    { hostPrefix: 'sample-pr-:443' },
    { hostPrefix: '*.sample-pr-' },
    { hostPrefix: 'sample-(.*)-' },
    { hostPrefix: 'sample-${prNumber}-' },
    { hostPrefix: 'Sample-pr-' },
    { hostPrefix: 'a'.repeat(52) + '-' },
    { hostPrefix: 'sample-pr-\n' },
    { hostPrefix: 'sample/pr-' },
    { hostSuffix: '' },
    { hostSuffix: 'apps.example.test' },
    { hostSuffix: '.apps..example.test' },
    { hostSuffix: '.apps.example.test.' },
    { hostSuffix: '.apps.example.test:443' },
    { hostSuffix: '.apps.example.test@other.test' },
    { hostSuffix: '.apps.example.test/path' },
    { hostSuffix: '.apps.example.test?x=1' },
    { hostSuffix: '.apps.example.test#fragment' },
    { hostSuffix: '.*.example.test' },
    { hostSuffix: '.apps.ｅxample.test' },
    { hostSuffix: '.apps.EXAMPLE.test' },
    { hostSuffix: '.apps.example.test\n' },
    { hostSuffix: '.apps.-example.test' },
    { hostSuffix: '.apps.example-.test' },
    { hostSuffix: `.${'a'.repeat(64)}.test` },
    { hostSuffix: '.127.0.0.1' },
    { callbackPath: '' },
    { callbackPath: 'api/auth/callback/provider' },
    { callbackPath: '//other.example.test/callback' },
    { callbackPath: '/api/../callback' },
    { callbackPath: '/api/./callback' },
    { callbackPath: '/api/%2e%2e/callback' },
    { callbackPath: '/api\\callback' },
    { callbackPath: '/api//callback' },
    { callbackPath: '/api/callback?x=1' },
    { callbackPath: '/api/callback#fragment' },
    { callbackPath: '/api/*' },
    { callbackPath: '/api/(.*)' },
    { callbackPath: '/api/${provider}' },
    { callbackPath: '/api/callback\n' },
  ])('denies malformed literal components %j', bad => {
    expect(resolve({ ...enabled, clients: [{ ...client, ...bad }] })).toBeNull();
  });

  it('rejects invalid PR numbers and unvalidated policies in the URI builder', () => {
    for (const pr of ['0', '0340', '-1', '１', '1e2', '1234567890123', '340?uri=other', '340/other']) {
      expect(() => buildPreviewOAuthCallbackUri(client, pr)).toThrow();
    }
    expect(() => buildPreviewOAuthCallbackUri({ ...client, hostSuffix: '.example.test:443' }, '340')).toThrow();
  });
});
