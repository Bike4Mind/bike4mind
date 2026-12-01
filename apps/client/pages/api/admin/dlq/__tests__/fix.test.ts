// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  post: undefined as ((req: unknown, res: unknown) => Promise<unknown>) | undefined,
  options: undefined as unknown,
  attach: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.options = options;
    return {
      post: (fn: typeof h.post) => {
        h.post = fn;
      },
    };
  },
}));
vi.mock('@bike4mind/server-utils/admin/dlq/fixLink', () => ({ attachDlqFix: h.attach }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
import '../fix';

describe('POST /api/admin/dlq/fix', () => {
  beforeEach(() => {
    h.attach.mockReset();
    h.audit.mockReset().mockResolvedValue(undefined);
  });
  it('requires settings:manage', () => {
    expect(h.options).toMatchObject({ adminPermissions: { POST: 'settings:manage' } });
  });
  it('attaches the fix as the signed-in admin and audits it', async () => {
    const previousFix = { repository: 'o/r', pullNumber: 6 };
    const result = { signature: 'abc', repository: 'o/r', pullNumber: 7, fixVerification: 'verified', previousFix };
    h.attach.mockResolvedValue(result);
    const { req, res } = createMocks({
      method: 'POST',
      body: { queue: 'q', message: 'm', prUrl: ' https://github.com/o/r/pull/7 ' },
    });
    Object.assign(req, { user: { id: 'admin-1' } });
    await h.post!(req, res);
    expect(h.attach).toHaveBeenCalledWith({
      queueLabel: 'q',
      messageId: 'm',
      prUrl: 'https://github.com/o/r/pull/7',
      attachedBy: 'admin-1',
    });
    expect(h.audit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'ops.dlq.fix.attached', details: expect.objectContaining({ previousFix }) })
    );
    expect(res._getJSONData()).toEqual(result);
  });
  it.each([
    ['a missing URL', { queue: 'q', message: 'm', prUrl: '' }],
    ['an oversized queue', { queue: 'q'.repeat(257), message: 'm', prUrl: 'https://github.com/o/r/pull/7' }],
    ['an oversized message', { queue: 'q', message: 'm'.repeat(257), prUrl: 'https://github.com/o/r/pull/7' }],
  ])('rejects %s before touching anything', async (_name, body) => {
    const { req, res } = createMocks({ method: 'POST', body });
    Object.assign(req, { user: { id: 'admin-1' } });
    await expect(h.post!(req, res)).rejects.toThrow();
    expect(h.attach).not.toHaveBeenCalled();
  });
});
