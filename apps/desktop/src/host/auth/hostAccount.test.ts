import { describe, expect, it } from 'vitest';
import type { AuthState } from '@shared/auth';
import { HOST_ACCOUNT_DISPLAY_NAME_MAX, HOST_ACCOUNT_EMAIL_MAX, hostMethods } from '@shared/hostProtocol';
import { accountOf } from './hostAccount';

const state = (overrides: Partial<AuthState>): AuthState =>
  ({
    status: 'signed-out',
    environment: { preset: 'hosted', url: 'https://example.test', label: 'Test' },
    hostedAvailable: true,
    storage: 'available',
    busy: 'idle',
    ...overrides,
  }) as AuthState;

describe('accountOf', () => {
  it('names the user and environment once signed in', () => {
    expect(accountOf(state({ status: 'signed-in', user: { id: 'u1' } as AuthState['user'] }))).toEqual({
      userId: 'u1',
      environmentUrl: 'https://example.test',
    });
  });

  it('adds the name and email to show, preferring the nickname to the username', () => {
    const user = { id: 'u1', email: 'ada@example.test', username: 'ada', nickname: 'Ada' } as AuthState['user'];
    expect(accountOf(state({ status: 'signed-in', user }))).toEqual({
      userId: 'u1',
      environmentUrl: 'https://example.test',
      displayName: 'Ada',
      email: 'ada@example.test',
    });
    const plain = { id: 'u1', username: 'ada' } as AuthState['user'];
    expect(accountOf(state({ status: 'signed-in', user: plain }))).toEqual({
      userId: 'u1',
      environmentUrl: 'https://example.test',
      displayName: 'ada',
    });
  });

  // The account rides in host/initialize, so a value the schema refuses would fail every handshake.
  it('keeps an over-long name or email inside what the host protocol accepts', () => {
    const user = {
      id: 'u1',
      email: `${'a'.repeat(HOST_ACCOUNT_EMAIL_MAX)}@example.test`,
      nickname: 'n'.repeat(HOST_ACCOUNT_DISPLAY_NAME_MAX + 50),
    } as AuthState['user'];
    const account = accountOf(state({ status: 'signed-in', user }));

    expect(account?.displayName).toHaveLength(HOST_ACCOUNT_DISPLAY_NAME_MAX);
    expect(account).not.toHaveProperty('email');
    expect(hostMethods['host/auth/status'].result.safeParse({ account }).success).toBe(true);
  });

  it('is null when signed out, or signed in without a user', () => {
    expect(accountOf(state({}))).toBeNull();
    expect(accountOf(state({ status: 'signed-in' }))).toBeNull();
  });
});
