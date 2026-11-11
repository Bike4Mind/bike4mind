import { describe, expect, it } from 'vitest';
import {
  PreviewOAuthPrNumberSchema,
  PreviewOAuthCallbackParamsSchema,
  PreviewOAuthCallbackQuerySchema,
  PreviewOAuthCallbackBodySchema,
  PreviewOAuthCallbackResponseSchema,
  PreviewOAuthCallbackMutationResponseSchema,
} from './previewOAuthCallback';

const observation = {
  clientId: 'b4m_sample_1234abcd',
  prNumber: '340',
  callbackUri: 'https://sample-pr-340.apps.example.test/api/auth/callback/provider',
  present: true,
  changed: false,
  requestId: 'request-sample',
  observedAt: '2026-01-01T00:00:00.000Z',
};

describe('preview OAuth callback schemas', () => {
  it('keeps canonical positive ASCII PR numbers as strings', () => {
    for (const pr of ['1', '340', '999999999999']) {
      expect(PreviewOAuthPrNumberSchema.parse(pr)).toBe(pr);
      expect(PreviewOAuthCallbackParamsSchema.parse({ prNumber: pr })).toEqual({ prNumber: pr });
    }
  });

  it.each([
    '',
    '0',
    '0340',
    '-1',
    '+1',
    '１',
    '١',
    '1e2',
    '1.0',
    ' 1',
    '1 ',
    '1\n',
    '1/2',
    '1234567890123',
    340,
    ['340'],
    null,
  ])('refuses noncanonical PR input %j', pr => expect(PreviewOAuthPrNumberSchema.safeParse(pr).success).toBe(false));

  it('refuses extra path fields and all query parameters', () => {
    expect(PreviewOAuthCallbackParamsSchema.safeParse({ prNumber: ['340'] }).success).toBe(false);
    expect(PreviewOAuthCallbackParamsSchema.safeParse({ prNumber: '340', clientId: 'other' }).success).toBe(false);
    expect(PreviewOAuthCallbackQuerySchema.parse({})).toEqual({});
    for (const query of [{ prNumber: '340' }, { uri: 'https://other.example.test' }, { clientId: 'other' }, null, []]) {
      expect(PreviewOAuthCallbackQuerySchema.safeParse(query).success).toBe(false);
    }
  });

  it('accepts an absent or empty JSON body and refuses any body content', () => {
    expect(PreviewOAuthCallbackBodySchema.safeParse(undefined).success).toBe(true);
    expect(PreviewOAuthCallbackBodySchema.safeParse({}).success).toBe(true);
    for (const body of [
      null,
      [],
      '',
      'x',
      { uri: 'https://other.example.test' },
      { clientId: 'other' },
      { isActive: true },
      { clientSecret: 'sentinel' },
    ]) {
      expect(PreviewOAuthCallbackBodySchema.safeParse(body).success).toBe(false);
    }
  });

  it('returns only the strict observation fields with changed false', () => {
    expect(PreviewOAuthCallbackResponseSchema.parse(observation)).toEqual(observation);
    for (const extra of [
      { auditId: 'audit-sample' },
      { clientSecret: 'sentinel' },
      { redirectUris: [] },
      { trust: {} },
    ]) {
      expect(PreviewOAuthCallbackResponseSchema.safeParse({ ...observation, ...extra }).success).toBe(false);
    }
    expect(PreviewOAuthCallbackResponseSchema.safeParse({ ...observation, changed: true }).success).toBe(false);
  });

  it('requires a committed audit ID for mutation responses including no-ops', () => {
    expect(PreviewOAuthCallbackMutationResponseSchema.safeParse(observation).success).toBe(false);
    for (const changed of [false, true]) {
      expect(
        PreviewOAuthCallbackMutationResponseSchema.parse({ ...observation, changed, auditId: 'audit-sample' })
      ).toEqual({ ...observation, changed, auditId: 'audit-sample' });
    }
    expect(PreviewOAuthCallbackMutationResponseSchema.safeParse({ ...observation, auditId: '' }).success).toBe(false);
    expect(
      PreviewOAuthCallbackMutationResponseSchema.safeParse({ ...observation, auditId: 'audit-sample', key: 'sentinel' })
        .success
    ).toBe(false);
  });

  it('rejects invalid response values', () => {
    for (const bad of [
      { clientId: '' },
      { prNumber: '01' },
      { requestId: '' },
      { observedAt: 'yesterday' },
      { callbackUri: 'http://other.example.test' },
      { callbackUri: 'https://user@other.example.test/callback' },
      { callbackUri: 'https://other.example.test/callback#fragment' },
    ]) {
      expect(PreviewOAuthCallbackResponseSchema.safeParse({ ...observation, ...bad }).success).toBe(false);
    }
  });

  it.each(['', 'not-a-uri', '/callback', 'https://example.test:443/callback', 'https://example.test/callback?x=1'])(
    'rejects malformed and noncanonical response callback URI %j',
    callbackUri =>
      expect(PreviewOAuthCallbackResponseSchema.safeParse({ ...observation, callbackUri }).success).toBe(false)
  );
});
