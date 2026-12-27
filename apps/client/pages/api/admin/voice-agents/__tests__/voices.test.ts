import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequest } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const { fetchElevenLabsVoices, getSettingsValue, route } = vi.hoisted(() => ({
  fetchElevenLabsVoices: vi.fn(),
  getSettingsValue: vi.fn(),
  route: { get: undefined as Handler | undefined },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: () => chain,
      get: (handler: Handler) => {
        route.get = handler;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue,
}));
vi.mock('@bike4mind/voice', () => ({ fetchElevenLabsVoices }));

import '../voices';

const makeReq = () =>
  Object.assign(createRequest({ method: 'GET', url: '/api/admin/voice-agents/voices' }), {
    user: { id: 'admin-1', isAdmin: true },
    logger: { error: vi.fn(), warn: vi.fn() },
  });

const makeRes = () => {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
};

describe('GET /api/admin/voice-agents/voices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingsValue.mockImplementation((name: string) => (name === 'voiceV2Enabled' ? false : 'xi-test-key'));
    fetchElevenLabsVoices.mockResolvedValue([{ id: 'v1', name: 'Aria', labels: {} }]);
  });

  it('returns the voice catalog while voiceV2Enabled is off', async () => {
    const res = makeRes();

    await route.get?.(makeReq(), res);

    expect(fetchElevenLabsVoices).toHaveBeenCalledExactlyOnceWith('xi-test-key');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ voices: [{ id: 'v1', name: 'Aria', labels: {} }] });
  });

  it('returns 503 when the ElevenLabs server key is not configured', async () => {
    getSettingsValue.mockReturnValue('');

    await expect(route.get?.(makeReq(), makeRes())).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchElevenLabsVoices).not.toHaveBeenCalled();
  });

  it('maps an upstream failure to a generic 502', async () => {
    fetchElevenLabsVoices.mockRejectedValue(new Error('upstream detail'));

    await expect(route.get?.(makeReq(), makeRes())).rejects.toMatchObject({ statusCode: 502 });
  });
});
