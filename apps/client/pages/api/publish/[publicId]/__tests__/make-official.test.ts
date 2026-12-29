import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({ convert: vi.fn(), gate: vi.fn(), options: undefined as unknown }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.options = options;
    return { post: (gate: unknown, handler: unknown) => Object.assign(handler as object, { gate }) };
  },
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ outboundActionGate: () => h.gate }));
vi.mock('@server/services/publish/convertToOfficialPost', () => ({ convertToOfficialPost: h.convert }));

import { PublishServiceError } from '@server/services/publish/publishServiceError';
import handler from '../make-official';

const ORG = '65000000000000000000000a';
const call = async (body: unknown, user: unknown = { id: 'u1', isAdmin: false }) => {
  const { req, res } = createMocks({ method: 'POST', query: { publicId: 'page-1' }, body: body as object });
  Object.assign(req, { user, logger: {} });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() };
};

describe('POST /api/publish/[publicId]/make-official', () => {
  beforeEach(() => h.convert.mockReset().mockResolvedValue({ publicId: 'page-1' }));

  it('takes a signed-in session only, behind the outbound action gate', () => {
    expect(h.options).toEqual({ auth: 'jwtOnly' });
    expect((handler as unknown as { gate: unknown }).gate).toBe(h.gate);
  });

  it('converts the page in the address as the caller', async () => {
    expect(await call({ organizationId: ORG, slug: 'launch', publicId: 'other' })).toMatchObject({ status: 200 });
    expect(h.convert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        publicId: 'page-1',
        organizationId: ORG,
        slug: 'launch',
        user: expect.objectContaining({ id: 'u1' }),
      })
    );
  });

  it('passes no admin flag on, so an admin converts under the same rules as any other publisher', async () => {
    const createdAt = new Date('2025-01-01');
    await call({ organizationId: ORG }, { id: 'admin1', isAdmin: true, createdAt });
    expect(h.convert.mock.calls[0][0].user).toEqual({ id: 'admin1', createdAt });
  });

  it('refuses a request without a user or a valid organization', async () => {
    expect((await call({ organizationId: ORG }, null)).status).toBe(401);
    expect((await call({ organizationId: 'nope' })).status).toBe(400);
    expect(h.convert).not.toHaveBeenCalled();
  });

  it('answers a refusal with its status and code, and lets anything else reach the error handler', async () => {
    h.convert.mockRejectedValueOnce(new PublishServiceError(409, 'Taken', { errorCode: 'official_address_taken' }));
    expect(await call({ organizationId: ORG })).toMatchObject({
      status: 409,
      body: { error: 'Taken', code: 'official_address_taken' },
    });
    h.convert.mockRejectedValueOnce(new Error('storage down'));
    await expect(call({ organizationId: ORG })).rejects.toThrow('storage down');
  });
});
