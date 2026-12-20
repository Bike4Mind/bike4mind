import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  assertRealtimeAgentReady,
  mintRealtimeConversationToken,
  RealtimeAgentNotReadyError,
  resetRealtimeAgentChecks,
} from './realtimeVoiceAgent';

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

const readyAgent = (
  over: { realtime?: string | null; auth?: boolean; maxDuration?: number; voice?: boolean } = {}
) => ({
  conversation_config: {
    realtime_model: 'realtime' in over ? over.realtime : 'eleven_realtime_v1_max',
    conversation: { max_duration_seconds: over.maxDuration ?? 300 },
  },
  platform_settings: {
    auth: { enable_auth: over.auth ?? true },
    overrides: { conversation_config_override: { tts: { voice_id: over.voice ?? false } } },
  },
});

describe('assertRealtimeAgentReady', () => {
  beforeEach(() => resetRealtimeAgentChecks());

  it('passes an authenticated Realtime agent capped at the hold length', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(readyAgent()));
    await expect(assertRealtimeAgentReady('key', 'agent-1', fetchImpl)).resolves.toEqual({
      voiceOverride: false,
      liveVoiceLabels: [],
      supportedVoices: [],
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.elevenlabs.io/v1/convai/agents/agent-1', {
      method: 'GET',
      headers: { 'xi-api-key': 'key' },
    });
  });

  it.each([
    ['not in Realtime voice mode', readyAgent({ realtime: null })],
    ['does not require authentication', readyAgent({ auth: false })],
    ['more than 300', readyAgent({ maxDuration: 600 })],
    ['more than 300', { ...readyAgent(), conversation_config: { realtime_model: 'eleven_realtime_v1_max' } }],
  ])('refuses an agent that %s', async (reason, agent) => {
    const fetchImpl = vi.fn().mockResolvedValue(json(agent));
    const check = assertRealtimeAgentReady('key', 'agent-1', fetchImpl);
    await expect(check).rejects.toBeInstanceOf(RealtimeAgentNotReadyError);
    await expect(check).rejects.toThrow(reason);
  });

  it('reports whether the agent lets a call pick its voice', async () => {
    const on = vi.fn().mockResolvedValue(json(readyAgent({ voice: true })));
    await expect(assertRealtimeAgentReady('key', 'agent-on', on)).resolves.toEqual({
      voiceOverride: true,
      liveVoiceLabels: [],
      supportedVoices: [],
    });

    const off = vi.fn().mockResolvedValue(json(readyAgent({ voice: false })));
    await expect(assertRealtimeAgentReady('key', 'agent-off', off)).resolves.toEqual({
      voiceOverride: false,
      liveVoiceLabels: [],
      supportedVoices: [],
    });

    const missing = vi
      .fn()
      .mockResolvedValue(json({ ...readyAgent(), platform_settings: { auth: { enable_auth: true } } }));
    await expect(assertRealtimeAgentReady('key', 'agent-none', missing)).resolves.toEqual({
      voiceOverride: false,
      liveVoiceLabels: [],
      supportedVoices: [],
    });
  });

  it("lists the agent's supported voices with their ids, skipping any without a label", async () => {
    const agent = readyAgent();
    const withVoices = {
      ...agent,
      conversation_config: {
        ...agent.conversation_config,
        tts: {
          supported_voices: [
            { label: 'Sarah', voice_id: 'sarah-id' },
            { label: '', voice_id: 'blank-id' },
            {},
            { label: 'Roger', voice_id: '' },
          ],
        },
      },
    };
    const fetchImpl = vi.fn().mockResolvedValue(json(withVoices));
    await expect(assertRealtimeAgentReady('key', 'agent-1', fetchImpl)).resolves.toEqual({
      voiceOverride: false,
      liveVoiceLabels: ['Sarah', 'Roger'],
      supportedVoices: [{ label: 'Sarah', voiceId: 'sarah-id' }, { label: 'Roger' }],
    });
  });

  it('returns the remembered voice setting on a cached pass without a request', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(readyAgent({ voice: true })));
    await assertRealtimeAgentReady('key', 'agent-1', fetchImpl, 0);
    await expect(assertRealtimeAgentReady('key', 'agent-1', fetchImpl, 1000)).resolves.toEqual({
      voiceOverride: true,
      liveVoiceLabels: [],
      supportedVoices: [],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses an agent the key cannot read', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({}, 404));
    await expect(assertRealtimeAgentReady('key', 'agent-1', fetchImpl)).rejects.toThrow('status 404');
  });

  it('remembers a pass for ten minutes and never a refusal', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(readyAgent({ auth: false })));
    await expect(assertRealtimeAgentReady('key', 'agent-1', fetchImpl, 0)).rejects.toThrow();

    fetchImpl.mockResolvedValue(json(readyAgent()));
    await assertRealtimeAgentReady('key', 'agent-1', fetchImpl, 0);
    await assertRealtimeAgentReady('key', 'agent-1', fetchImpl, 10 * 60 * 1000 - 1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await assertRealtimeAgentReady('key', 'agent-1', fetchImpl, 10 * 60 * 1000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('mintRealtimeConversationToken', () => {
  it('returns the token minted for the agent', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ token: 'tok' }));
    await expect(mintRealtimeConversationToken('key', 'agent 1', fetchImpl)).resolves.toBe('tok');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=agent%201',
      {
        method: 'GET',
        headers: { 'xi-api-key': 'key' },
      }
    );
  });

  it('throws on a refused request and on a reply without a token', async () => {
    await expect(mintRealtimeConversationToken('key', 'a', vi.fn().mockResolvedValue(json({}, 401)))).rejects.toThrow(
      'conversation token fetch failed: 401'
    );
    await expect(mintRealtimeConversationToken('key', 'a', vi.fn().mockResolvedValue(json({})))).rejects.toThrow(
      'missing token'
    );
  });
});
