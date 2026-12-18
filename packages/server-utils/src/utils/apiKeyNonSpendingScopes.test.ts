import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@bike4mind/common';
import {
  apiKeyUpgradeUrl,
  BILLED_ROUTE_MESSAGE,
  billedRouteRefusal,
  narrowKeyToNonSpending,
  paidScopesRefusal,
} from './apiKeyNonSpendingScopes';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('narrowKeyToNonSpending', () => {
  it('keeps only non-spending scopes and caps the ceiling at private', () => {
    expect(narrowKeyToNonSpending(['me:read', 'ai:chat', 'notebooks:read', 'functions:invoke'])).toEqual({
      scopes: ['me:read', 'notebooks:read'],
      paidScopes: ['ai:chat', 'functions:invoke'],
      exposureCeiling: 'private',
    });
  });
});

describe('apiKeyUpgradeUrl', () => {
  it('is a path when the stage has no APP_URL', () => {
    vi.stubEnv('APP_URL', '');
    expect(apiKeyUpgradeUrl()).toBe('/subscribe');
  });

  it('is absolute when the stage knows its URL', () => {
    vi.stubEnv('APP_URL', 'https://app.example.test/');
    expect(apiKeyUpgradeUrl()).toBe('https://app.example.test/subscribe');
  });
});

describe('paidScopesRefusal', () => {
  it('names the refused scopes and carries the upgrade link', () => {
    vi.stubEnv('APP_URL', '');
    const error = paidScopesRefusal(['ai:chat']);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(error.message).toContain('ai:chat');
    expect(error.additionalInfo).toEqual({ paid_scopes: ['ai:chat'], upgrade_url: '/subscribe' });
  });
});

describe('billedRouteRefusal', () => {
  it('says the route spends credits and carries the upgrade link', () => {
    vi.stubEnv('APP_URL', '');
    const error = billedRouteRefusal();
    expect(error.message).toBe(BILLED_ROUTE_MESSAGE);
    expect(error.additionalInfo).toEqual({ upgrade_url: '/subscribe' });
  });
});
