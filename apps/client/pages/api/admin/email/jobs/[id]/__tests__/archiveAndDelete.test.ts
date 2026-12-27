// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  audit: vi.fn(),
  findById: vi.fn(),
  deleteIfIdle: vi.fn(),
  archive: vi.fn(),
  unarchive: vi.fn(),
  hasRealAttempts: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
        put: (fn: RouteFn) => ((routes.PUT = fn), chain),
        delete: (fn: RouteFn) => ((routes.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findById,
    deleteIfIdle: h.deleteIfIdle,
    archive: h.archive,
    unarchive: h.unarchive,
  },
  emailSendAttemptRepository: { hasRealAttempts: h.hasRealAttempts },
  emailTemplateRepository: {},
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import jobHandler from '../index';
import archiveHandler from '../archive';
import unarchiveHandler from '../unarchive';

const call = async (handler: unknown, method: 'POST' | 'DELETE') => {
  const { req, res } = createMocks({ method, query: { id: 'job-1' } });
  (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true, name: 'Admin', email: 'a@example.com' };
  try {
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
    return { status: res._getStatusCode(), body: res._getJSONData() };
  } catch (error) {
    const { statusCode, message } = error as { statusCode?: number; message: string };
    return { status: statusCode, body: { message } };
  }
};

const draft = {
  id: 'job-1',
  name: 'Launch',
  templateId: 'tpl-1',
  status: EmailJobStatus.DRAFT,
  overallStatus: EmailJobOverallStatus.DRAFT,
};
const sent = { ...draft, status: EmailJobStatus.COMPLETED, overallStatus: EmailJobOverallStatus.COMPLETE };

beforeEach(() => {
  vi.clearAllMocks();
  h.audit.mockResolvedValue(null);
  h.findById.mockResolvedValue(draft);
  h.hasRealAttempts.mockResolvedValue(false);
  h.deleteIfIdle.mockResolvedValue(true);
});

describe('DELETE /api/admin/email/jobs/:id', () => {
  it('deletes a never-sent draft and records the audit entry', async () => {
    const { status } = await call(jobHandler, 'DELETE');

    expect(status).toBe(200);
    expect(h.hasRealAttempts).toHaveBeenCalledWith(['job-1']);
    expect(h.deleteIfIdle).toHaveBeenCalledWith('job-1');
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.deleted',
      target: { kind: 'settings', id: 'job-1', displayName: 'Launch' },
    });
  });

  it('refuses a job with a real send attempt', async () => {
    h.hasRealAttempts.mockResolvedValue(true);

    const { status, body } = await call(jobHandler, 'DELETE');

    expect(status).toBe(400);
    expect(body.message).toBe('This campaign has been sent, so it cannot be deleted. Archive it instead.');
    expect(h.deleteIfIdle).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['scheduled', { ...draft, status: EmailJobStatus.SCHEDULED }],
    ['sending', { ...draft, overallStatus: EmailJobOverallStatus.SENDING }],
  ])('refuses a %s job', async (_label, job) => {
    h.findById.mockResolvedValue(job);
    h.deleteIfIdle.mockResolvedValue(false);

    const { status, body } = await call(jobHandler, 'DELETE');

    expect(status).toBe(400);
    expect(body.message).toBe('This campaign is sending or scheduled. Cancel it first.');
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing job', async () => {
    h.findById.mockResolvedValue(null);

    const { status } = await call(jobHandler, 'DELETE');

    expect(status).toBe(404);
    expect(h.deleteIfIdle).not.toHaveBeenCalled();
  });

  it('answers 404 when the job is deleted between the read and the delete', async () => {
    h.findById.mockResolvedValueOnce(draft).mockResolvedValueOnce(null);
    h.deleteIfIdle.mockResolvedValue(false);

    expect((await call(jobHandler, 'DELETE')).status).toBe(404);
  });
});

describe('POST /api/admin/email/jobs/:id/archive', () => {
  it('archives a sent job and records the audit entry', async () => {
    h.findById.mockResolvedValue(sent);
    h.archive.mockResolvedValue({ ...sent, archivedAt: new Date() });

    const { status, body } = await call(archiveHandler, 'POST');

    expect(status).toBe(200);
    expect(body.archivedAt).toBeTruthy();
    expect(h.archive).toHaveBeenCalledWith('job-1', 'admin-1');
    expect(h.audit.mock.calls[0][1]).toMatchObject({ action: 'email.job.archived' });
  });

  it('is idempotent for an archived job', async () => {
    h.findById.mockResolvedValue({ ...sent, archivedAt: new Date() });

    const { status } = await call(archiveHandler, 'POST');

    expect(status).toBe(200);
    expect(h.archive).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['a never-sent draft', draft, 'This campaign was never sent. Delete it instead.'],
    [
      'an active job',
      { ...sent, status: EmailJobStatus.SCHEDULED },
      'This campaign is sending or scheduled. Cancel it first.',
    ],
  ])('refuses %s', async (_label, job, message) => {
    h.findById.mockResolvedValue(job);
    h.archive.mockResolvedValue(null);

    const { status, body } = await call(archiveHandler, 'POST');

    expect(status).toBe(400);
    expect(body.message).toBe(message);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing job', async () => {
    h.findById.mockResolvedValue(null);

    expect((await call(archiveHandler, 'POST')).status).toBe(404);
  });
});

describe('POST /api/admin/email/jobs/:id/unarchive', () => {
  it('clears the archive and records the audit entry', async () => {
    h.findById.mockResolvedValue({ ...sent, archivedAt: new Date() });
    h.unarchive.mockResolvedValue({ ...sent, archivedAt: null });

    const { status } = await call(unarchiveHandler, 'POST');

    expect(status).toBe(200);
    expect(h.unarchive).toHaveBeenCalledWith('job-1');
    expect(h.audit.mock.calls[0][1]).toMatchObject({ action: 'email.job.unarchived' });
  });

  it('leaves a job that is not archived alone', async () => {
    h.findById.mockResolvedValue(sent);

    expect((await call(unarchiveHandler, 'POST')).status).toBe(200);
    expect(h.unarchive).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });
});
