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
    // Field names per the SupportedVoice schema in the ElevenLabs API reference (GET /v1/convai/agents/{agent_id}).
    tts?: { supported_voices?: Array<{ label?: unknown; voice_id?: unknown }> };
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
  /** The agent's supported voices, as the admin voice list compares against them. */
  supportedVoices: RealtimeAgentVoice[];
}

export interface RealtimeAgentVoice {
  label: string;
  voiceId?: string;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

// Agents that passed the check on this instance, by id, with when the pass expires.
const readyUntil = new Map<string, { until: number; info: RealtimeAgentInfo }>();

/** Clears the cached checks. For tests. */
export function resetRealtimeAgentChecks(): void {
  readyUntil.clear();
  callLengthCappedUntil.clear();
}

/**
 * Reads the agent's configuration. A missing agent or a refused key is our configuration
 * (RealtimeAgentNotReadyError); any other failure is the provider's, and the caller treats it as busy.
 */
/** A non-2xx ElevenLabs response; `status` lets the routes tell a provider at capacity from a fault. */
export class VoiceProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'VoiceProviderHttpError';
  }
}

async function fetchAgentConfig(
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch
): Promise<AgentConfigResponse> {
  const res = await fetchImpl(`${CONVAI_BASE}/agents/${encodeURIComponent(agentId)}`, {
    method: 'GET',
    headers: { 'xi-api-key': apiKey },
  });
  if (!res.ok) {
    const message = `agent fetch failed with status ${res.status}`;
    if (res.status === 401 || res.status === 403 || res.status === 404) throw new RealtimeAgentNotReadyError(message);
    throw new VoiceProviderHttpError(message, res.status);
  }
  return (await res.json()) as AgentConfigResponse;
}

// ElevenLabs bills a call for as long as it stays connected, while the hold covers MAX_SESSION_SECONDS.
function assertCallLengthCapped(agent: AgentConfigResponse): void {
  const maxDuration = agent.conversation_config?.conversation?.max_duration_seconds;
  if (typeof maxDuration !== 'number' || maxDuration <= 0 || maxDuration > MAX_SESSION_SECONDS) {
    throw new RealtimeAgentNotReadyError(
      `agent allows conversations of ${maxDuration ?? 'unlimited'} seconds, more than ${MAX_SESSION_SECONDS}`
    );
  }
}

// Voice v2 agents that passed the call-length check on this instance, by id, with when the pass expires.
const callLengthCappedUntil = new Map<string, number>();

/**
 * Throws RealtimeAgentNotReadyError unless a Voice v2 agent caps its calls at the length a credit
 * hold covers, the same rule assertRealtimeAgentReady applies to the realtime agent. A pass is
 * remembered for a while, so most calls skip the request.
 */
export async function assertVoiceAgentCallLengthCapped(
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now()
): Promise<void> {
  const until = callLengthCappedUntil.get(agentId);
  if (until && until > now) return;
  assertCallLengthCapped(await fetchAgentConfig(apiKey, agentId, fetchImpl));
  callLengthCappedUntil.set(agentId, now + AGENT_CHECK_TTL_MS);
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

  const agent = await fetchAgentConfig(apiKey, agentId, fetchImpl);

  if (!agent.conversation_config?.realtime_model) {
    throw new RealtimeAgentNotReadyError('agent is not in Realtime voice mode');
  }
  if (agent.platform_settings?.auth?.enable_auth !== true) {
    throw new RealtimeAgentNotReadyError('agent does not require authentication');
  }
  assertCallLengthCapped(agent);
  const supportedVoices = (agent.conversation_config.tts?.supported_voices ?? []).flatMap(
    ({ label, voice_id: voiceId }): RealtimeAgentVoice[] =>
      isNonEmptyString(label) ? [{ label, ...(isNonEmptyString(voiceId) ? { voiceId } : {}) }] : []
  );
  const info: RealtimeAgentInfo = {
    voiceOverride: agent.platform_settings?.overrides?.conversation_config_override?.tts?.voice_id === true,
    liveVoiceLabels: supportedVoices.map(voice => voice.label),
    supportedVoices,
  };
  readyUntil.set(agentId, { until: now + AGENT_CHECK_TTL_MS, info });
  return info;
}

/**
 * A minted call token and, when the response carries one, the id ElevenLabs gave the conversation
 * (GET /v1/convai/conversation/token returns `{ token, conversation_id }`:
 * https://elevenlabs.io/docs/api-reference/conversations/get-webrtc-token).
 */
export type RealtimeConversationToken = { token: string; conversationId: string | null };

/** Mints the short-lived token the browser connects a WebRTC call to the agent with. */
export async function mintRealtimeConversationToken(
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch = fetch
): Promise<RealtimeConversationToken> {
  const res = await fetchImpl(`${CONVAI_BASE}/conversation/token?agent_id=${encodeURIComponent(agentId)}`, {
    method: 'GET',
    headers: { 'xi-api-key': apiKey },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new VoiceProviderHttpError(`ElevenLabs conversation token fetch failed: ${res.status} ${detail}`, res.status);
  }
  const body = (await res.json()) as { token?: unknown; conversation_id?: unknown };
  if (typeof body.token !== 'string' || !body.token) {
    throw new Error('ElevenLabs conversation token response missing token');
  }
  return {
    token: body.token,
    conversationId: typeof body.conversation_id === 'string' && body.conversation_id ? body.conversation_id : null,
  };
}
