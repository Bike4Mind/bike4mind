import { describe, expect, it } from 'vitest';
import {
  ActivityInsightsReceipt,
  ACTIVITY_INSIGHTS_MAX_SUBJECTS,
  isActivityInsightsPersonId,
} from '../types/entities/ActivityInsightsReportTypes';
const base = {
  reportId: 'a'.repeat(24),
  ownerToken: 'owner',
  intentHash: 'a'.repeat(64),
  state: 'running',
  admissionGeneration: 0,
  leaseExpiresAt: 1,
};
const output = {
  message: 'alice@example.test and bob@example.test',
  displayDate: '2026-12-02',
  hasInsights: true,
  hadProviderCall: true,
};
describe('protected activity report receipt contract', () => {
  it('refuses output before its source subjects have been bound', () => {
    expect(() => ActivityInsightsReceipt.parse({ ...base, result: output })).toThrow('subject provenance');
  });
  it('retains the exact mixed report only within the subject-aware receipt', () => {
    expect(
      ActivityInsightsReceipt.parse({
        ...base,
        subjectsBound: true,
        subjectIds: ['subject-a', 'subject-b'],
        result: output,
      }).result
    ).toEqual(output);
  });
  it('rejects excessive provenance rather than silently truncating subjects', () => {
    expect(() =>
      ActivityInsightsReceipt.parse({ ...base, subjectIds: Array(ACTIVITY_INSIGHTS_MAX_SUBJECTS + 1).fill('subject') })
    ).toThrow();
  });
  it.each(['delivery_pending', 'delivery_accepted'] as const)('requires stored output and provenance for %s', state => {
    expect(() => ActivityInsightsReceipt.parse({ ...base, state })).toThrow('Delivery requires');
    expect(() => ActivityInsightsReceipt.parse({ ...base, state, subjectsBound: true })).toThrow('Delivery requires');
    expect(() => ActivityInsightsReceipt.parse({ ...base, state, result: output })).toThrow('subject provenance');
    expect(ActivityInsightsReceipt.parse({ ...base, state, subjectsBound: true, result: output }).state).toBe(state);
  });
});

describe('activity report person identity boundary', () => {
  it.each(['a'.repeat(24), 'A'.repeat(24), '0123456789abcdefABCDEF12'])('accepts real-form person ID %s', id => {
    expect(isActivityInsightsPersonId(id)).toBe(true);
  });
  it.each([
    undefined,
    null,
    42,
    {},
    [],
    '',
    'fleet-usage-export',
    'SYSTEM',
    '0'.repeat(24),
    'a'.repeat(23),
    'g'.repeat(24),
    ' ' + 'a'.repeat(24),
  ])('rejects non-person/placeholder %#', id => {
    expect(isActivityInsightsPersonId(id)).toBe(false);
  });
});
