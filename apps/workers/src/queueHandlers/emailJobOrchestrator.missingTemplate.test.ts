import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';

const h = vi.hoisted(() => ({ findJob: vi.fn(), findTemplate: vi.fn(), update: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  emailJobRepository: { findById: h.findJob, update: h.update },
  emailTemplateRepository: { findById: h.findTemplate },
  emailSendAttemptRepository: {},
}));
vi.mock('@bike4mind/server-utils/email/emailRecipients', () => ({
  configuredInternalStaffDomains: () => [],
  filterUnsubscribed: vi.fn(),
  resolveRecipientsForUserIds: vi.fn(),
  resolveRecipientsFromFilter: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger:
    (fn: (event: unknown, context: unknown, logger: unknown) => Promise<void>) => (event: unknown, context: unknown) =>
      fn(event, context, { info: vi.fn(), error: vi.fn(), warn: vi.fn(), updateMetadata: vi.fn() }),
}));
vi.mock('sst', () => ({ Resource: {} }));

import { dispatch } from './emailJobOrchestrator';

const run = (jobId: string, payload: Record<string, unknown> = {}) =>
  (dispatch as unknown as (event: unknown, context: unknown) => Promise<void>)(
    { Records: [{ body: JSON.stringify({ jobId, ...payload }) }] },
    {}
  );

beforeEach(() => {
  vi.clearAllMocks();
});

describe('emailJobOrchestrator with a missing template', () => {
  it('records that the failed run was a test', async () => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'gone', status: EmailJobStatus.QUEUED });
    h.findTemplate.mockResolvedValue(null);

    await run('job-1', { testMode: true });

    expect(h.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: EmailJobStatus.FAILED, onlyTestRunsFailed: true })
    );
  });

  it.each([
    ['a real run failed', { status: EmailJobStatus.FAILED, onlyTestRunsFailed: false }, true, false],
    [
      'a real run failed and a test then finished',
      { status: EmailJobStatus.COMPLETED, onlyTestRunsFailed: false },
      true,
      false,
    ],
    ['an unrecorded run failed', { status: EmailJobStatus.FAILED }, true, false],
    ['a test run failed', { status: EmailJobStatus.FAILED, onlyTestRunsFailed: true }, true, true],
    ['a test run failed, now a real one', { status: EmailJobStatus.FAILED, onlyTestRunsFailed: true }, false, false],
  ])('keeps the failure history after %s', async (_case, state, testMode, onlyTestRunsFailed) => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'gone', ...state });
    h.findTemplate.mockResolvedValue(null);

    await run('job-1', { testMode });

    expect(h.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ onlyTestRunsFailed }));
  });

  it('fails a queued run on both statuses so the job can be sent again', async () => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'gone', status: EmailJobStatus.QUEUED });
    h.findTemplate.mockResolvedValue(null);

    await run('job-1');

    expect(h.update).toHaveBeenCalledExactlyOnceWith({
      id: 'job-1',
      status: EmailJobStatus.FAILED,
      overallStatus: EmailJobOverallStatus.FAILED,
      onlyTestRunsFailed: false,
    });
  });
});
