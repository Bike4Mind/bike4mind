import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connectDB: vi.fn(),
  sweepAbuseAssessments: vi.fn(),
  applyAutoContainment: vi.fn(),
  expireInterventionHolds: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@bike4mind/database', () => ({ connectDB: h.connectDB }));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    withMetadata() {
      return h.logger;
    }
  },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://host/%STAGE%' } }));
vi.mock('@bike4mind/server-utils/security/abuseAssessment/abuseAssessment', () => ({
  sweepAbuseAssessments: h.sweepAbuseAssessments,
}));
vi.mock('@bike4mind/server-utils/security/abuseAssessment/linkedAccountEvidence', () => ({
  linkedAccountGroupEvidence: vi.fn(),
}));
vi.mock('@workers/security/autoContainment/executor', () => ({
  applyAutoContainment: h.applyAutoContainment,
  liveAutoContainmentDeps: vi.fn(() => ({})),
}));
vi.mock('@workers/security/autoContainment/expiry', () => ({ expireInterventionHolds: h.expireInterventionHolds }));

import { handler } from './abuseAssessmentSweep';

const context = { awsRequestId: 'r1', functionName: 'sweep', getRemainingTimeInMillis: () => 900_000 };

beforeEach(() => {
  vi.clearAllMocks();
  h.expireInterventionHolds.mockResolvedValue({ holds: 0 });
});

describe('abuseAssessmentSweep handler', () => {
  it('reports the containment tally in the finish log and the return value', async () => {
    const sweepResult = { assessed: 3 };
    h.sweepAbuseAssessments.mockImplementation(async ({ deps }) => {
      await deps.afterAssessment({ id: 'a1' });
      await deps.afterAssessment({ id: 'a2' });
      await deps.afterAssessment({ id: 'a3' });
      return sweepResult;
    });
    h.applyAutoContainment
      .mockResolvedValueOnce({ status: 'skipped', reason: 'not_abuse' })
      .mockResolvedValueOnce({ status: 'skipped', reason: 'not_abuse' })
      .mockResolvedValueOnce({ status: 'decided', decision: { outcome: 'would_contain' } });

    const result = await handler(undefined as never, context as never);

    const expected = {
      assessed: 3,
      containment: { 'skipped:not_abuse': 2, 'decided:would_contain': 1 },
    };
    expect(result).toEqual(expected);
    expect(h.logger.info).toHaveBeenCalledWith('Abuse assessment sweep finished', expected);
  });
});
