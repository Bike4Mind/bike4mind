import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const h = vi.hoisted(() => ({
  handler: null as null | Handler,
  options: undefined as unknown,
  findById: vi.fn(),
  unlocks: vi.fn(),
}));
vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    use: () => chain,
    get: (fn: Handler) => {
      h.handler = fn;
      return chain;
    },
  };
  return {
    baseApi: (options: unknown) => {
      h.options = options;
      return chain;
    },
  };
});
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => vi.fn() }));
vi.mock('@bike4mind/database', () => ({ userRepository: { findById: h.findById } }));
vi.mock('@bike4mind/server-utils/security/riskReviewAutoApproval', () => ({
  loadRiskReviewAutoApprovalRules: async () => 'rules',
  heldGrantUnlocksAfterPayment: h.unlocks,
}));
await import('@pages/api/users/me/signup-grant-hold');

const account = (band: string) => ({
  id: 'user-1',
  signupGrant: { stage: 'signup', signupCredits: 100, creditsReleased: 0 },
  signupGrantAssessment: { band, status: 'evaluated', reasons: ['torExit'] },
});
const get = async () => {
  const { req, res } = createMocks({ method: 'GET', query: { userId: 'someone-else' } });
  Object.assign(req, { user: { id: 'user-1' } });
  await h.handler!(req, res);
  return res;
};

describe('GET /api/users/me/signup-grant-hold', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is first-party only and reads the caller, ignoring a userId query', async () => {
    h.findById.mockResolvedValue(account('review'));
    await get();
    expect(h.options).toEqual({ auth: 'jwtOnly' });
    expect(h.findById).toHaveBeenCalledExactlyOnceWith('user-1');
  });

  it.each([true, false])(
    'says only that the credits are held and whether a payment unlocks them (%s)',
    async unlocks => {
      h.findById.mockResolvedValue(account('review'));
      h.unlocks.mockReturnValue(unlocks);
      const res = await get();
      expect(res._getJSONData()).toEqual({ hold: { unlocksAfterPayment: unlocks, paidCredits: 'after_purchase' } });
      expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    }
  );

  it('says paid credits work once the account has paid, and not while another reason keeps the review', async () => {
    const riskScore = { reviewState: 'pending', reviewCause: 'grant_hold' };
    const paid = { ...account('review'), lastCreditsPurchasedAt: new Date() };
    h.unlocks.mockReturnValue(true);
    h.findById
      .mockResolvedValueOnce({ ...paid, riskScore })
      .mockResolvedValueOnce({ ...paid, riskScore: { reviewState: 'pending' } });
    expect((await get())._getJSONData().hold.paidCredits).toBe('usable');
    expect((await get())._getJSONData().hold.paidCredits).toBe('blocked');
  });

  it('reports no hold for a reduced signup or a missing account', async () => {
    h.findById.mockResolvedValueOnce(account('reduced')).mockResolvedValueOnce(null);
    expect((await get())._getJSONData()).toEqual({ hold: null });
    expect((await get())._getJSONData()).toEqual({ hold: null });
  });
});
