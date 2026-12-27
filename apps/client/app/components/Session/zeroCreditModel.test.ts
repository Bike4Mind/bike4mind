import { describe, it, expect } from 'vitest';
import { zeroCreditReason } from './zeroCreditModel';

describe('zeroCreditReason', () => {
  it('blames an unverified email for a held starter grant', () => {
    expect(zeroCreditReason({ awaitingVerification: true, personal: true })).toMatch(/verify your email/i);
  });

  it('says the grant is on hold, not spent, while a risk review decides it', () => {
    const reason = zeroCreditReason({ awaitingVerification: false, heldForReview: 'risk_review', personal: true });
    expect(reason).toBe('Your free credits are on hold while we review your signup.');
    expect(reason).not.toMatch(/used all/i);
  });

  it('says the grant is being prepared, not spent, while the daily budget pause holds it', () => {
    const reason = zeroCreditReason({ awaitingVerification: false, budgetPaused: true, personal: true });
    expect(reason).toBe('Your free credits are being prepared.');
    expect(reason).not.toMatch(/used all/i);
  });

  it('keeps the verify-email reason ahead of the budget pause', () => {
    expect(zeroCreditReason({ awaitingVerification: true, budgetPaused: true, personal: true })).toMatch(
      /verify your email/i
    );
  });

  it('keeps the organization reason when the budget pause is set on the personal account', () => {
    expect(zeroCreditReason({ awaitingVerification: false, budgetPaused: true, personal: false })).toMatch(
      /organization/i
    );
  });

  it('names the email domain when a domain hold is the reviewer', () => {
    expect(zeroCreditReason({ awaitingVerification: false, heldForReview: 'domain', personal: true })).toBe(
      'Your free credits are on hold while we review new signups from your email domain.'
    );
  });

  it('keeps the organization reason when a review hold is set on the personal account', () => {
    expect(zeroCreditReason({ awaitingVerification: false, heldForReview: 'risk_review', personal: false })).toMatch(
      /organization/i
    );
  });

  it.each([
    [
      true,
      'Your free credits are locked. Buying credits or starting a plan unlocks them once the payment settles. If you think this is a mistake, contact support.',
    ],
    [false, 'Your free credits are locked. If you think this is a mistake, contact support.'],
  ])('says the grant is locked, promising a payment unlock only when one works (%s)', (unlocksAfterPayment, copy) => {
    const lockedGrant = { unlocksAfterPayment };
    expect(zeroCreditReason({ awaitingVerification: false, lockedGrant, personal: true })).toBe(copy);
    expect(zeroCreditReason({ awaitingVerification: false, lockedGrant, personal: false })).toMatch(/organization/i);
  });

  it('says the personal balance is spent otherwise', () => {
    expect(zeroCreditReason({ awaitingVerification: false, personal: true })).toBe("You've used all of your credits.");
  });

  it("names the organization when the org's balance is the empty one", () => {
    expect(zeroCreditReason({ awaitingVerification: false, personal: false })).toBe(
      'Your organization has used all of its credits.'
    );
    expect(zeroCreditReason({ awaitingVerification: true, personal: false })).toMatch(/organization/i);
  });
});
