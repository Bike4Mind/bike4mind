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

const readyAgent = (over: { realtime?: string | null; auth?: boolean; maxDuration?: number } = {}) => ({
  conversation_config: {
    realtime_model: 'realtime' in over ? over.realtime : 'eleven_realtime_v1_max',
    conversation: { max_duration_seconds: over.maxDuration ?? 300 },
  },
  platform_settings: { auth: { enable_auth: over.auth ?? true } },
});

describe('assertRealtimeAgentReady', () => {
  beforeEach(() => resetRealtimeAgentChecks());

  it('passes an authenticated Realtime agent capped at the hold length', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(readyAgent()));
    await expect(assertRealtimeAgentReady('key', 'agent-1', fetchImpl)).resolves.toBeUndefined();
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
