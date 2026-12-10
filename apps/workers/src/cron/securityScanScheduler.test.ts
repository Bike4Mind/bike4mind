import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'aws-lambda';

const h = vi.hoisted(() => ({
  findDueScans: vi.fn(),
  updateById: vi.fn(),
  triggerGitHubWorkflow: vi.fn(),
  logAuditEvent: vi.fn(),
  getWorkflowIdForScanType: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' }, MONGODB_URI: { value: 'mongodb://%STAGE%' } } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(async () => undefined),
  securityScanScheduleRepository: { findDueScans: h.findDueScans, updateById: h.updateById },
}));
vi.mock('@bike4mind/server-utils/integrations/github/githubWorkflowTrigger', () => ({
  triggerGitHubWorkflow: h.triggerGitHubWorkflow,
  getTargetUrlForStage: () => 'https://app.example.com',
  getWorkflowIdForScanType: h.getWorkflowIdForScanType,
}));
vi.mock('@bike4mind/server-utils/utils/auditLog', () => ({
  logAuditEvent: h.logAuditEvent,
  AdminConfigAuditEvents: {
    SECURITY_SCAN_SCHEDULE_TRIGGERED: 'SECURITY_SCAN_SCHEDULE_TRIGGERED',
    SECURITY_SCAN_SCHEDULE_SKIPPED: 'SECURITY_SCAN_SCHEDULE_SKIPPED',
    SECURITY_SCAN_SCHEDULE_FAILED: 'SECURITY_SCAN_SCHEDULE_FAILED',
  },
}));

import { handler } from './securityScanScheduler';

const context = { awsRequestId: 'req-1', functionName: 'securityScanScheduler' } as Context;
const dueSchedule = (scanType: string) => ({
  id: `${scanType}-schedule`,
  scanType,
  stage: 'test',
  enabled: true,
  dayOfWeek: 0,
  timeOfDay: '02:00',
  nextRunAt: new Date('2026-11-01T02:00:00.000Z'),
  createdBy: 'admin-1',
});

describe('securityScanScheduler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.triggerGitHubWorkflow.mockResolvedValue(undefined);
    h.updateById.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
    h.getWorkflowIdForScanType.mockReturnValue('website-owasp-zap.yml');
  });

  it('starts a due website scan and leaves a stored schedule of another scan type untouched', async () => {
    h.findDueScans.mockResolvedValue([dueSchedule('cloud'), dueSchedule('web')]);

    const result = await handler({}, context);

    expect(result.statusCode).toBe(200);
    expect(h.triggerGitHubWorkflow).toHaveBeenCalledExactlyOnceWith({
      workflowId: 'website-owasp-zap.yml',
      inputs: { reason: 'scheduled-weekly', target: 'https://app.example.com', stage: 'test' },
    });
    expect(h.updateById).toHaveBeenCalledExactlyOnceWith(
      'web-schedule',
      expect.objectContaining({ lastRunAt: expect.any(Date) })
    );
    expect(h.logAuditEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ metadata: expect.objectContaining({ scanType: 'web' }) })
    );
    expect(JSON.parse(result.body).summary).toEqual({ total: 1, successful: 1, skipped: 0, failed: 0 });
  });

  it('records a failed audit event and still advances the schedule when the trigger is rejected', async () => {
    h.findDueScans.mockResolvedValue([dueSchedule('web')]);
    h.triggerGitHubWorkflow.mockRejectedValue(new Error('dispatch failed'));

    const result = await handler({}, context);

    expect(JSON.parse(result.body).summary).toEqual({ total: 1, successful: 0, skipped: 0, failed: 1 });
    expect(h.logAuditEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'SECURITY_SCAN_SCHEDULE_FAILED',
        metadata: expect.objectContaining({ error: 'dispatch failed' }),
      })
    );
    expect(h.updateById).toHaveBeenCalledExactlyOnceWith('web-schedule', { nextRunAt: expect.any(Date) });
  });

  it('fails the schedule when no workflow is configured for web scans', async () => {
    h.findDueScans.mockResolvedValue([dueSchedule('web')]);
    h.getWorkflowIdForScanType.mockReturnValue(null);

    const result = await handler({}, context);

    expect(h.triggerGitHubWorkflow).not.toHaveBeenCalled();
    expect(JSON.parse(result.body).summary).toEqual({ total: 1, successful: 0, skipped: 0, failed: 1 });
    expect(h.logAuditEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'SECURITY_SCAN_SCHEDULE_FAILED',
        metadata: expect.objectContaining({ error: 'No workflow configured for web scans' }),
      })
    );
  });

  it('skips a schedule inside the cooldown window and advances nextRunAt only', async () => {
    h.findDueScans.mockResolvedValue([{ ...dueSchedule('web'), lastRunAt: new Date() }]);

    const result = await handler({}, context);

    expect(h.triggerGitHubWorkflow).not.toHaveBeenCalled();
    expect(JSON.parse(result.body).summary).toEqual({ total: 1, successful: 0, skipped: 1, failed: 0 });
    expect(h.logAuditEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: 'SECURITY_SCAN_SCHEDULE_SKIPPED' })
    );
    expect(h.updateById).toHaveBeenCalledExactlyOnceWith('web-schedule', { nextRunAt: expect.any(Date) });
  });
});
