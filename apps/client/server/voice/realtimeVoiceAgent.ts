import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';

const CONVAI_BASE = 'https://api.elevenlabs.io/v1/convai';
const AGENT_CHECK_TTL_MS = 10 * 60 * 1000;

/** Why the configured agent cannot take realtime calls. The message is for the log, not the response. */
export class RealtimeAgentNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RealtimeAgentNotReadyError';
  }
}

interface AgentConfigResponse {
  conversation_config?: {
    realtime_model?: string | null;
    conversation?: { max_duration_seconds?: number };
    tts?: { supported_voices?: Array<{ label?: unknown }> };
  };
  platform_settings?: {
    auth?: { enable_auth?: boolean };
    overrides?: { conversation_config_override?: { tts?: { voice_id?: boolean } } };
  };
}

export interface RealtimeAgentInfo {
  /** The agent lets a call pick its own voice. */
  voiceOverride: boolean;
  /** Labels of the agent's supported voices, which a call can move to without reconnecting. */
  liveVoiceLabels: string[];
}

// Agents that passed the check on this instance, by id, with when the pass expires.
const readyUntil = new Map<string, { until: number; info: RealtimeAgentInfo }>();

/** Clears the cached checks. For tests. */
export function resetRealtimeAgentChecks(): void {
  readyUntil.clear();
}

/**
 * Throws RealtimeAgentNotReadyError unless the agent is one a realtime call may run on: in Realtime
 * voice mode, callable only with a token we mint, and capped at the length a credit hold covers
 * (the hold is the only thing that bounds what a call can cost us). A pass is remembered for a
 * while, so most calls skip the request. Returns what the agent allows a call to change.
 */
export async function assertRealtimeAgentReady(
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<RealtimeAgentInfo> {
  const cached = readyUntil.get(agentId);
  if (cached && cached.until > now) return cached.info;

  const res = await fetchImpl(`${CONVAI_BASE}/agents/${encodeURIComponent(agentId)}`, {
    method: 'GET',
    headers: { 'xi-api-key': apiKey },
  });
  if (!res.ok) {
    throw new RealtimeAgentNotReadyError(`agent fetch failed with status ${res.status}`);
  }
  const agent = (await res.json()) as AgentConfigResponse;

  if (!agent.conversation_config?.realtime_model) {
    throw new RealtimeAgentNotReadyError('agent is not in Realtime voice mode');
  }
  if (agent.platform_settings?.auth?.enable_auth !== true) {
    throw new RealtimeAgentNotReadyError('agent does not require authentication');
  }
  const maxDuration = agent.conversation_config.conversation?.max_duration_seconds;
  if (typeof maxDuration !== 'number' || maxDuration <= 0 || maxDuration > MAX_SESSION_SECONDS) {
    throw new RealtimeAgentNotReadyError(
      `agent allows conversations of ${maxDuration ?? 'unlimited'} seconds, more than ${MAX_SESSION_SECONDS}`
    );
  }
  const info: RealtimeAgentInfo = {
    voiceOverride: agent.platform_settings?.overrides?.conversation_config_override?.tts?.voice_id === true,
    liveVoiceLabels: (agent.conversation_config.tts?.supported_voices ?? [])
      .map(voice => voice.label)
      .filter((label): label is string => typeof label === 'string' && label.length > 0),
  };
  readyUntil.set(agentId, { until: now + AGENT_CHECK_TTL_MS, info });
  return info;
}

/** Mints the short-lived token the browser connects a WebRTC call to the agent with. */
export async function mintRealtimeConversationToken(
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const res = await fetchImpl(`${CONVAI_BASE}/conversation/token?agent_id=${encodeURIComponent(agentId)}`, {
    method: 'GET',
    headers: { 'xi-api-key': apiKey },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`ElevenLabs conversation token fetch failed: ${res.status} ${detail}`);
  }
  const token = ((await res.json()) as { token?: unknown }).token;
  if (typeof token !== 'string' || !token) {
    throw new Error('ElevenLabs conversation token response missing token');
  }
  return token;
}
