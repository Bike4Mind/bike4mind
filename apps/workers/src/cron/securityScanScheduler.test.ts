import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'aws-lambda';

const h = vi.hoisted(() => ({
  findDueScans: vi.fn(),
  updateById: vi.fn(),
  triggerGitHubWorkflow: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' }, MONGODB_URI: { value: 'mongodb://%STAGE%' } } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(async () => undefined),
  securityScanScheduleRepository: { findDueScans: h.findDueScans, updateById: h.updateById },
}));
vi.mock('@bike4mind/server-utils/integrations/github/githubWorkflowTrigger', () => ({
  triggerGitHubWorkflow: h.triggerGitHubWorkflow,
  getTargetUrlForStage: () => 'https://app.example.com',
  getWorkflowIdForScanType: () => 'website-owasp-zap.yml',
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
  });

  it('starts a due website scan and leaves a stored schedule of another scan type untouched', async () => {
    h.findDueScans.mockResolvedValue([dueSchedule('cloud'), dueSchedule('web')]);

    const result = await handler({}, context);

    expect(result.statusCode).toBe(200);
    expect(h.triggerGitHubWorkflow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workflowId: 'website-owasp-zap.yml' })
    );
    expect(h.updateById).toHaveBeenCalledExactlyOnceWith(
      'web-schedule',
      expect.objectContaining({ lastRunAt: expect.any(Date) })
    );
    expect(h.logAuditEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ metadata: expect.objectContaining({ scanType: 'web' }) })
    );
    expect(JSON.parse(result.body).summary).toEqual({ total: 1, successful: 1, skipped: 0, failed: 0 });
  });
});
