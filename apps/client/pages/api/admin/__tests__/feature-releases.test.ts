import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const mocks = vi.hoisted(() => ({
  options: vi.fn(),
  create: vi.fn(),
  findByIdAndDelete: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    mocks.options(options);
    return { post: (handler: unknown) => handler, delete: (handler: unknown) => handler };
  },
}));
vi.mock('@bike4mind/database', () => ({
  FeatureRelease: { create: mocks.create, findByIdAndDelete: mocks.findByIdAndDelete },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: mocks.audit }));
import createHandler from '../analytics/feature-releases';
import deleteHandler from '../analytics/feature-releases/[id]';

const ENTRY_ID = '64b7f0c2a1b2c3d4e5f60718';
const VALID = {
  feature: 'image_edit',
  kind: 'rollout',
  effectiveDay: '2026-06-10',
  clients: ['web', 'desktop'],
  plans: 'paid',
  note: 'Opened to paid web and desktop users',
  reason: 'Rollout or eligibility changed',
};
type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function run(handler: unknown, options: Parameters<typeof createMocks>[0]) {
  const { req, res } = createMocks(options);
  Object.assign(req, { user: { id: 'admin-1' } });
  await (handler as Handler)(req, res);
  return res;
}
beforeEach(() => {
  mocks.create.mockReset().mockResolvedValue({ _id: ENTRY_ID });
  mocks.findByIdAndDelete.mockReset();
  mocks.audit.mockReset().mockResolvedValue(null);
});

describe('feature release routes', () => {
  it('require settings:manage on a JWT session for both writes', () => {
    expect(mocks.options.mock.calls.map(call => call[0])).toEqual([
      { auth: 'jwtOnly', adminPermissions: { POST: 'settings:manage' } },
      { auth: 'jwtOnly', adminPermissions: { DELETE: 'settings:manage' } },
    ]);
  });

  it('records an entry with its author and audits it with the reason', async () => {
    const res = await run(createHandler, { method: 'POST', body: VALID });
    expect(res._getStatusCode()).toBe(201);
    const { reason, ...entry } = VALID;
    expect(mocks.create).toHaveBeenCalledWith({ ...entry, createdBy: 'admin-1' });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'settings.feature_release.created', reason, details: entry })
    );
  });

  it('rejects unknown features, impossible days, repeated clients, empty notes and extra fields', async () => {
    for (const body of [
      { ...VALID, feature: 'tool' },
      { ...VALID, effectiveDay: '2026-02-30' },
      { ...VALID, clients: ['web', 'web'] },
      { ...VALID, clients: ['system'] },
      { ...VALID, note: '   ' },
      { ...VALID, reason: '' },
      { ...VALID, createdBy: 'someone-else' },
    ]) {
      expect((await run(createHandler, { method: 'POST', body }))._getStatusCode()).toBe(400);
    }
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('removes an entry with a reason and keeps what it said in the audit entry', async () => {
    mocks.findByIdAndDelete.mockReturnValue({
      lean: async () => ({ ...VALID, reason: undefined, createdBy: 'admin-1' }),
    });
    const res = await run(deleteHandler, {
      method: 'DELETE',
      query: { id: ENTRY_ID },
      body: { reason: 'Recorded in error' },
    });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'settings.feature_release.deleted',
        reason: 'Recorded in error',
        details: expect.objectContaining({ feature: 'image_edit', effectiveDay: '2026-06-10' }),
      })
    );
  });

  it('refuses a removal without a reason or a valid id, and 404s a missing entry without auditing', async () => {
    expect((await run(deleteHandler, { method: 'DELETE', query: { id: ENTRY_ID }, body: {} }))._getStatusCode()).toBe(
      400
    );
    expect(
      (await run(deleteHandler, { method: 'DELETE', query: { id: 'x' }, body: { reason: 'r' } }))._getStatusCode()
    ).toBe(400);
    mocks.findByIdAndDelete.mockReturnValue({ lean: async () => null });
    expect(
      (await run(deleteHandler, { method: 'DELETE', query: { id: ENTRY_ID }, body: { reason: 'r' } }))._getStatusCode()
    ).toBe(404);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
