import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ baseApi: vi.fn(), offer: vi.fn(), handler: undefined as unknown }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    mocks.baseApi(options);
    return { get: (handler: unknown) => (mocks.handler = handler) };
  },
}));
vi.mock('@bike4mind/server-utils/billing/modelTrial', () => ({ getModelTrialOffer: mocks.offer }));

import '../model-trial';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
const run = async (req: Record<string, unknown> = {}) => {
  const res = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
  await (mocks.handler as Handler)({ user: { id: 'u1' }, logger: {}, ...req }, res);
  return res;
};

beforeEach(() => mocks.offer.mockReset());

describe('GET /api/model-trial', () => {
  it('accepts signed-in sessions only', () => {
    expect(mocks.baseApi).toHaveBeenCalledExactlyOnceWith({ auth: 'jwtOnly' });
  });

  it('returns the offer uncached', async () => {
    const offer = { modelId: 'better', modelName: 'Better', remaining: 2 };
    mocks.offer.mockResolvedValue(offer);
    const res = await run();
    expect(res.json).toHaveBeenCalledWith({ offer });
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(mocks.offer).toHaveBeenCalledWith(expect.objectContaining({ viaApiKey: false }));
  });

  it('returns null without an offer', async () => {
    mocks.offer.mockResolvedValue(null);
    expect((await run()).json).toHaveBeenCalledWith({ offer: null });
  });
});
