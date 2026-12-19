// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { DEFAULT_REALTIME_VOICES_SETTING, type RealtimeVoicesSetting } from '@bike4mind/common';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  getHandler: null as null | RouteHandler,
  settings: {} as Record<string, unknown>,
  assertAgent: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    get: (fn: RouteHandler) => {
      h.getHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: (name: string, _settings: unknown, fallback?: unknown) => h.settings[name] ?? fallback,
}));
vi.mock('@server/voice/realtimeVoiceAgent', () => ({ assertRealtimeAgentReady: h.assertAgent }));

await import('../voices');

const get = async () => {
  const { req, res } = createMocks({ method: 'GET' });
  Object.assign(req, { user: { id: 'user-1' }, logger: { info: vi.fn(), error: h.logError } });
  await h.getHandler!(req, res);
  return res;
};
const offered = async () => {
  const res = await get();
  expect(res._getStatusCode()).toBe(200);
  return (res._getJSONData() as { voices: Array<{ id: string | null; label: string }> }).voices;
};

const [SARAH, WILL, JESSICA] = DEFAULT_REALTIME_VOICES_SETTING.voices;

describe('GET /api/voice/realtime/voices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.settings = { voiceRealtimeEnabled: true, voiceRealtimeAgentId: 'agent-1', elevenLabsServerApiKey: 'el-key' };
    h.assertAgent.mockResolvedValue({
      voiceOverride: true,
      liveVoiceLabels: ['Roger', 'Sarah', 'Will', 'Jessica'],
      supportedVoices: [],
    });
  });

  it('is refused while realtime voice is off', async () => {
    h.settings.voiceRealtimeEnabled = false;
    await expect(get()).rejects.toThrow('Realtime voice is not enabled');
    expect(h.assertAgent).not.toHaveBeenCalled();
  });

  it.each(['voiceRealtimeAgentId', 'elevenLabsServerApiKey'])('answers 503 without %s, as a call does', async key => {
    delete h.settings[key];
    await expect(get()).rejects.toMatchObject({ statusCode: 503 });
  });

  it("lists the agent voice first, then the setting's voices in order, when nothing is saved", async () => {
    const voices = await offered();
    expect(voices).toEqual([
      { id: null, name: 'Default', label: 'Roger', description: 'The standard voice', hue: 252 },
      {
        id: SARAH.id,
        name: 'Sarah',
        label: 'Sarah',
        description: SARAH.description,
        hue: 45,
        sampleUrl: SARAH.sampleUrl,
      },
      { id: WILL.id, name: 'Will', label: 'Will', description: WILL.description, hue: 170, sampleUrl: WILL.sampleUrl },
      {
        id: JESSICA.id,
        name: 'Jessica',
        label: 'Jessica',
        description: JESSICA.description,
        hue: 90,
        sampleUrl: JESSICA.sampleUrl,
      },
    ]);
    expect(h.assertAgent).toHaveBeenCalledWith('el-key', 'agent-1');
  });

  it('follows the saved order and hides a disabled voice', async () => {
    const saved: RealtimeVoicesSetting = {
      defaultVoice: { label: 'Roger', description: 'Mine', sampleUrl: SARAH.sampleUrl },
      voices: [JESSICA, { ...WILL, enabled: false }, SARAH],
    };
    h.settings.voiceRealtimeVoices = saved;

    const voices = await offered();
    expect(voices.map(voice => voice.label)).toEqual(['Roger', 'Jessica', 'Sarah']);
    expect(voices[0]).toMatchObject({ description: 'Mine', sampleUrl: SARAH.sampleUrl });
  });

  it('hides a voice whose label the agent does not list', async () => {
    h.assertAgent.mockResolvedValue({ voiceOverride: true, liveVoiceLabels: ['Will'], supportedVoices: [] });
    expect((await offered()).map(voice => voice.label)).toEqual(['Roger', 'Will']);
  });

  it('offers only the agent voice when the agent takes no other', async () => {
    h.assertAgent.mockResolvedValue({ voiceOverride: false, liveVoiceLabels: ['Sarah'], supportedVoices: [] });
    expect((await offered()).map(voice => voice.id)).toEqual([null]);
  });

  it.each([
    ['refuses the agent', Object.assign(new Error('agent is not in Realtime voice mode'), { name: 'NotReady' })],
    ['cannot reach the provider', new TypeError('fetch failed')],
  ])('offers only the agent voice, and logs, when the agent check %s', async (_, error) => {
    h.assertAgent.mockRejectedValue(error);

    const res = await get();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().voices.map((voice: { id: string | null }) => voice.id)).toEqual([null]);
    expect(h.logError).toHaveBeenCalledWith('[voice-realtime/voices] agent check failed', { err: error.message });
    expect(JSON.stringify(res._getJSONData())).not.toMatch(/agent-1|el-key|fetch failed|Realtime voice mode/);
  });
});
