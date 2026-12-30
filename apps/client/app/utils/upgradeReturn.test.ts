import { beforeEach, describe, expect, it } from 'vitest';
import {
  markUpgradeCheckoutStarted,
  rememberUpgradeModel,
  takeUpgradeReturn,
  UPGRADE_RETURN_TTL_MS,
} from './upgradeReturn';

const OPUS = { id: 'opus', name: 'Opus', sessionId: 'chat-1' };

describe('upgradeReturn', () => {
  beforeEach(() => window.sessionStorage.clear());

  it('returns the clicked model once, after a checkout was started', () => {
    rememberUpgradeModel('u1', OPUS);
    expect(takeUpgradeReturn()).toBeNull();

    markUpgradeCheckoutStarted('u1');
    expect(takeUpgradeReturn()).toEqual({ userId: 'u1', model: OPUS });
    expect(takeUpgradeReturn()).toBeNull();
  });

  it('returns no model for an upgrade that did not start from one', () => {
    rememberUpgradeModel('u1', OPUS);
    rememberUpgradeModel('u1', null);
    markUpgradeCheckoutStarted('u1');

    expect(takeUpgradeReturn()).toEqual({ userId: 'u1', model: null });
  });

  it('does not hand one user the model another clicked', () => {
    rememberUpgradeModel('u1', OPUS);
    markUpgradeCheckoutStarted('u2');

    expect(takeUpgradeReturn()).toEqual({ userId: 'u2', model: null });
  });

  it('forgets an old checkout and unreadable storage', () => {
    markUpgradeCheckoutStarted('u1', 1_000);
    expect(takeUpgradeReturn(1_000 + UPGRADE_RETURN_TTL_MS)).toBeNull();

    window.sessionStorage.setItem('b4m-upgrade-return', '{not json');
    expect(takeUpgradeReturn()).toBeNull();
  });
});
