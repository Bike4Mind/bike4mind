import { beforeEach, describe, expect, it } from 'vitest';
import {
  markUpgradeCheckoutStarted,
  readUpgradeModel,
  takeUpgradeReturn,
  UPGRADE_MODEL_STATE_KEY,
  UPGRADE_RETURN_TTL_MS,
} from './upgradeReturn';

const OPUS = { id: 'opus', name: 'Opus', sessionId: 'chat-1' };
const PATH = '/notebooks/chat-1';
const CHECKOUT = { userId: 'u1', model: OPUS, priceId: 'price_pro', pathname: PATH, checkoutSessionId: 'cs_test_1' };
const STARTED_AT = 1_000;

describe('upgradeReturn', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.history.replaceState({}, '', PATH);
  });

  it('takes the intent only from the Billing history entry and account that opened it', () => {
    window.history.pushState(
      { [UPGRADE_MODEL_STATE_KEY]: { ...OPUS, at: STARTED_AT, userId: 'u1' } },
      '',
      '?billing=plans'
    );
    expect(readUpgradeModel('u1', STARTED_AT)).toEqual(OPUS);
    expect(readUpgradeModel('u2', STARTED_AT)).toBeNull();
    expect(readUpgradeModel('u1', STARTED_AT + UPGRADE_RETURN_TTL_MS)).toBeNull();

    window.history.replaceState({}, '', PATH);
    window.history.pushState({}, '', '?billing=plans');
    expect(readUpgradeModel('u1', STARTED_AT)).toBeNull();
  });

  it('takes the paid model once from the tab that started the exact checkout', () => {
    markUpgradeCheckoutStarted(CHECKOUT, STARTED_AT);
    expect(takeUpgradeReturn('cs_test_1', PATH, STARTED_AT)).toMatchObject(CHECKOUT);
    expect(takeUpgradeReturn('cs_test_1', PATH, STARTED_AT)).toBeNull();
  });

  it.each([
    ['a different checkout', 'cs_test_2', PATH],
    ['a different chat', 'cs_test_1', '/notebooks/chat-2'],
    ['a cancel', null, PATH],
  ])('discards stale context on %s', (_reason, checkoutSessionId, pathname) => {
    markUpgradeCheckoutStarted(CHECKOUT, STARTED_AT);
    expect(takeUpgradeReturn(checkoutSessionId, pathname, STARTED_AT)).toBeNull();
    expect(takeUpgradeReturn('cs_test_1', PATH, STARTED_AT)).toBeNull();
  });

  it('forgets expired and malformed checkout context', () => {
    markUpgradeCheckoutStarted(CHECKOUT, STARTED_AT);
    expect(takeUpgradeReturn('cs_test_1', PATH, STARTED_AT + UPGRADE_RETURN_TTL_MS)).toBeNull();

    window.sessionStorage.setItem('b4m-upgrade-return', '{not json');
    expect(takeUpgradeReturn('cs_test_1', PATH, STARTED_AT)).toBeNull();
  });
});
