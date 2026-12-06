import { describe, expect, it } from 'vitest';
import { ActivityInsightsReceipt, ACTIVITY_INSIGHTS_MAX_SUBJECTS } from '../types/entities/ActivityInsightsReportTypes';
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
});
