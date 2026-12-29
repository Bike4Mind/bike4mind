import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { fetchElevenLabsVoices, getSettingsMap, getSettingsValue } = vi.hoisted(() => ({
  fetchElevenLabsVoices: vi.fn(),
  getSettingsMap: vi.fn(),
  getSettingsValue: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', async () =>
  (await import('@server/middlewares/__tests__/adminApiMock')).adminApiMock()
);
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap, getSettingsValue }));
vi.mock('@bike4mind/voice', () => ({ fetchElevenLabsVoices }));

import handler from '../voices';

const voices = [{ id: 'v1', name: 'Aria', labels: {} }];
const supportAdmin = { id: 'support-1', adminPermissions: ['support:read'] };

const get = async (user: { id: string; adminPermissions: string[] } = supportAdmin) => {
  const { req, res } = createMocks({ method: 'GET', url: '/api/admin/voice-agents/voices' });
  Object.assign(req, { user, logger: { error: vi.fn() } });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return res;
};

describe('GET /api/admin/voice-agents/voices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingsMap.mockResolvedValue({});
    getSettingsValue.mockImplementation((name: string) => (name === 'elevenLabsServerApiKey' ? 'xi-test-key' : false));
    fetchElevenLabsVoices.mockResolvedValue(voices);
  });

  it('declares JWT-only authentication and support:read for GET', () => {
    expect(handler).toHaveProperty('_config', { auth: 'jwtOnly', adminPermissions: { GET: 'support:read' } });
  });

  it('returns the catalog for a support admin while Voice v2 is off', async () => {
    const res = await get();

    expect(getSettingsMap).toHaveBeenCalledExactlyOnceWith(
      { adminSettings: expect.any(Object) },
      { names: ['elevenLabsServerApiKey'] }
    );
    expect(fetchElevenLabsVoices).toHaveBeenCalledExactlyOnceWith('xi-test-key');
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ voices });
  });

  it('rejects an admin without support:read before requesting the catalog', async () => {
    await expect(get({ id: 'other-admin', adminPermissions: ['models:curate'] })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(getSettingsMap).not.toHaveBeenCalled();
    expect(fetchElevenLabsVoices).not.toHaveBeenCalled();
  });

  it('returns 503 when the ElevenLabs server key is not configured', async () => {
    getSettingsValue.mockReturnValue('');

    await expect(get()).rejects.toMatchObject({
      statusCode: 503,
      additionalInfo: { errorCode: 'provider_not_configured' },
    });
    expect(fetchElevenLabsVoices).not.toHaveBeenCalled();
  });

  it('maps an upstream failure to a generic 502', async () => {
    fetchElevenLabsVoices.mockRejectedValue(new Error('upstream detail'));

    await expect(get()).rejects.toMatchObject({ statusCode: 502, message: 'Failed to fetch ElevenLabs voices' });
  });
});
