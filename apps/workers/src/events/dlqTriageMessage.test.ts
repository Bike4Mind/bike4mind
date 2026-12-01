import { describe, expect, it, vi } from 'vitest';
import type { AdminAiSuggestionItem } from '@bike4mind/common';
import { buildDlqFixExpirySection, buildDlqTriageSection } from './dlqTriageMessage';
import { postAlarmToSlack } from './alarmSlackMessage';

describe('DLQ triage Slack surface', () => {
  it('renders a short dead-letter id and a console link, not proposed-action facts', () => {
    const suggestion = {
      entityId: 'fixture:123456789-secret',
      actionClass: 'safe-transient',
      verdict: 'replay',
      reasons: [{ text: 'Recorded timeout on a safe queue.' }],
      proposedAction: { body: 'private payload' },
    } as unknown as AdminAiSuggestionItem;
    const text = buildDlqTriageSection('fixture', [suggestion], 'https://example.test');
    expect(text).toContain('Dead letter 12345678: safe-transient - replay');
    expect(text).toContain('dlqQueue=fixture&dlqMessage=123456789-secret');
    expect(text).not.toContain('private payload');
  });
  it('reports ambiguous delivery without retrying', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('timeout'));
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(
        postAlarmToSlack('https://example.test', { text: 'triage', blocks: [] }, { atMostOnce: true })
      ).resolves.toEqual({ state: 'unconfirmed' });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('DLQ triage grouping and fix expiry notice', () => {
  const facts = (failureSignature?: string) => ({
    coverage: 'partial-sqs-sample',
    failureSource: 'recorded',
    failureCategory: 'bug',
    consumerVersion: 'unknown',
    fixVerification: 'unavailable',
    entityContext: 'unavailable',
    owner: 'Accounts',
    expiry: { status: 'outside-24-hours', estimatedExpiresAt: null, explanation: 'x' },
    logFallback: { status: 'not-needed', sampledEvents: 0 },
    issueDraft: null,
    ...(failureSignature ? { failureSignature } : {}),
  });
  const suggestion = (id: string, failureSignature?: string) =>
    ({
      entityId: `fixture:${id}`,
      actionClass: 'review-required',
      verdict: 'investigate',
      reasons: [{ text: 'Recorded bug.' }],
      proposedAction: { facts: facts(failureSignature) },
    }) as unknown as AdminAiSuggestionItem;

  it('groups dead letters that share a failure signature and leaves singles flat', () => {
    const text = buildDlqTriageSection('fixture', [
      suggestion('aaaaaaaa-1', 'abcdef0123456789'),
      suggestion('bbbbbbbb-2'),
      suggestion('cccccccc-3', 'abcdef0123456789'),
      suggestion('dddddddd-4', '9999999999999999'),
    ]);
    expect(text.split('\n')).toEqual([
      'Failure signature abcdef01 (2 dead letters):',
      '- Dead letter aaaaaaaa: review-required - investigate. Recorded bug.',
      '- Dead letter cccccccc: review-required - investigate. Recorded bug.',
      'Dead letter bbbbbbbb: review-required - investigate. Recorded bug.',
      'Dead letter dddddddd: review-required - investigate. Recorded bug.',
    ]);
  });

  it('names the owner and the fix, and never implies an automatic replay', () => {
    const evidence = {
      ...facts('abcdef0123456789'),
      fixVerification: 'verified',
      fixPr: { repository: 'o/r', pullNumber: 7 },
      expiry: { status: 'within-24-hours', estimatedExpiresAt: '2026-12-02T00:00:00.000Z', explanation: 'x' },
    } as never;
    const text = buildDlqFixExpirySection(
      'fixture',
      [{ messageId: '123456789-secret', evidence }],
      'https://example.test'
    );
    expect(text).toContain(
      'Owner Accounts: 1 dead letter has a verified fix running on fixture and expires within 24 hours'
    );
    expect(text).toContain('nothing is replayed automatically');
    expect(text).toContain('Dead letter 12345678: Fix: o/r#7. Estimated expiry 2026-12-02T00:00:00.000Z.');
    expect(text).toContain('dlqMessage=123456789-secret');
    expect(text).not.toContain('Showing');
  });

  it('reports the full count when the notice lists only some of them', () => {
    const evidence = {
      ...facts('abcdef0123456789'),
      fixVerification: 'verified',
      expiry: { status: 'within-24-hours', estimatedExpiresAt: null, explanation: 'x' },
    } as never;
    const text = buildDlqFixExpirySection('fixture', [{ messageId: 'aaaaaaaa-1', evidence }], undefined, 10);
    expect(text).toContain('Owner Accounts: 10 dead letters have a verified fix running on fixture and expire');
    expect(text).toContain('Showing 1 of 10; the rest are in the console.');
  });
});
