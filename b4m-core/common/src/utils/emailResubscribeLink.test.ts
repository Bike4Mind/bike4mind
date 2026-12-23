import { describe, expect, it } from 'vitest';
import { canLinkResubscribe } from './emailResubscribeLink';

const SENT_AT = new Date('2026-03-01T00:00:00Z');
const link = { attemptId: 'attempt-1', sentAt: SENT_AT };

describe('canLinkResubscribe', () => {
  it('allows a link when there are no preferences at all', () => {
    expect(canLinkResubscribe(null, link)).toBe(true);
    expect(canLinkResubscribe(undefined, link)).toBe(true);
  });

  it('allows a link when there is no unsubscribedAt', () => {
    expect(canLinkResubscribe({ unsubscribedAt: undefined }, link)).toBe(true);
  });

  it('allows a link whose email predates the unsubscribe', () => {
    expect(canLinkResubscribe({ unsubscribedAt: new Date('2026-02-01T00:00:00Z') }, link)).toBe(true);
  });

  it('refuses a link whose email is older than a later unsubscribe made elsewhere', () => {
    expect(
      canLinkResubscribe(
        { unsubscribedAt: new Date('2026-04-01T00:00:00Z'), unsubscribedViaAttemptId: 'attempt-other' },
        link
      )
    ).toBe(false);
  });

  it('refuses a link whose email is older than a later unsubscribe made by no link at all', () => {
    expect(canLinkResubscribe({ unsubscribedAt: new Date('2026-04-01T00:00:00Z') }, link)).toBe(false);
  });

  it('allows a link to undo an unsubscribe it made itself, even though its email is older', () => {
    expect(
      canLinkResubscribe(
        { unsubscribedAt: new Date('2026-04-01T00:00:00Z'), unsubscribedViaAttemptId: 'attempt-1' },
        link
      )
    ).toBe(true);
  });

  it('refuses a link whose email exactly matches the unsubscribe time (not strictly earlier)', () => {
    expect(canLinkResubscribe({ unsubscribedAt: SENT_AT }, link)).toBe(false);
  });
});
