import { describe, expect, it } from 'vitest';
import { ADMIN_ASSISTANT_SURFACE } from './adminAssistant';
import { ForbiddenError } from './errors';
import {
  TEMPORARY_SESSION_REFUSAL,
  assertSessionNotTemporary,
  isTemporarySession,
  resolveSessionRetentionMode,
} from './sessionRetention';

describe('resolveSessionRetentionMode', () => {
  it('makes an admin-assistant session temporary whatever the client asks for', () => {
    expect(resolveSessionRetentionMode(ADMIN_ASSISTANT_SURFACE)).toBe('temporary');
    expect(resolveSessionRetentionMode(ADMIN_ASSISTANT_SURFACE, 'standard')).toBe('temporary');
  });

  it('is temporary elsewhere only on request', () => {
    expect(resolveSessionRetentionMode(undefined)).toBeUndefined();
    expect(resolveSessionRetentionMode('notebook', 'standard')).toBeUndefined();
    expect(resolveSessionRetentionMode('notebook', 'temporary')).toBe('temporary');
  });
});

describe('isTemporarySession', () => {
  it.each([
    [{ retentionMode: 'temporary' }, true],
    [{ retentionMode: 'standard' }, false],
    [{}, false],
    [null, false],
    [undefined, false],
  ])('%j -> %s', (session, expected) => {
    expect(isTemporarySession(session)).toBe(expected);
  });
});

describe('assertSessionNotTemporary', () => {
  it('lets a standard session through', () => {
    expect(() => assertSessionNotTemporary({ retentionMode: 'standard' }, 'share')).not.toThrow();
    expect(() => assertSessionNotTemporary(null, 'publish')).not.toThrow();
  });

  it('refuses a temporary session with a typed 403 naming the action', () => {
    let thrown: unknown;
    try {
      assertSessionNotTemporary({ retentionMode: 'temporary' }, 'publish');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ForbiddenError);
    expect(thrown).toMatchObject({
      message: `${TEMPORARY_SESSION_REFUSAL} published.`,
      additionalInfo: { reason: 'temporary_session', action: 'publish' },
    });
  });
});
