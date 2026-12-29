/**
 * ElevenLabs' own record of an agent conversation, which settleVoiceHold.ts bills a realtime voice
 * call from. GET /v1/convai/conversations/{conversation_id}:
 * https://elevenlabs.io/docs/api-reference/conversations/get
 */
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { z } from 'zod';

const CONVERSATIONS_BASE = 'https://api.elevenlabs.io/v1/convai/conversations';

/** Settlement runs inside the end request and the sweep, so a slow provider must not hold either up. */
export const PROVIDER_CONVERSATION_TIMEOUT_MS = 5_000;

const conversationSchema = z.object({
  conversation_id: z.string(),
  status: z.enum(['initiated', 'in-progress', 'processing', 'done', 'failed']),
  metadata: z.object({
    start_time_unix_secs: z.number().int().nonnegative(),
    call_duration_secs: z.number().int().nonnegative(),
  }),
});

export type ProviderConversationStatus = z.infer<typeof conversationSchema>['status'];

export type ProviderConversation = {
  status: ProviderConversationStatus;
  startedAt: Date;
  durationSeconds: number;
};

/** `unavailable` covers every reason the record could not be read: no key, timeout, an error status, a bad body. */
export type ProviderConversationLookup =
  { kind: 'found'; conversation: ProviderConversation } | { kind: 'unavailable'; reason: string };

export type ProviderConversationReader = (
  conversationId: string,
  options?: { timeoutMs?: number }
) => Promise<ProviderConversationLookup>;

/** Fetch one conversation's record. Never throws: a failure is `unavailable`, for the caller's fallback. */
export async function fetchProviderConversation(
  apiKey: string,
  conversationId: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<ProviderConversationLookup> {
  const { fetchImpl = fetch, timeoutMs = PROVIDER_CONVERSATION_TIMEOUT_MS } = options;
  let body: unknown;
  try {
    const res = await fetchImpl(`${CONVERSATIONS_BASE}/${encodeURIComponent(conversationId)}`, {
      method: 'GET',
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { kind: 'unavailable', reason: `status ${res.status}` };
    body = await res.json();
  } catch (err) {
    return { kind: 'unavailable', reason: err instanceof Error ? err.name : 'fetch failed' };
  }
  const parsed = conversationSchema.safeParse(body);
  if (!parsed.success) return { kind: 'unavailable', reason: 'unexpected response shape' };
  // The record must be the one asked for, or it says nothing about this call.
  if (parsed.data.conversation_id !== conversationId)
    return { kind: 'unavailable', reason: 'conversation id mismatch' };
  return {
    kind: 'found',
    conversation: {
      status: parsed.data.status,
      startedAt: new Date(parsed.data.metadata.start_time_unix_secs * 1000),
      durationSeconds: parsed.data.metadata.call_duration_secs,
    },
  };
}

/** The default reader: the platform ElevenLabs key from admin settings, which also mints the call's token. */
export const readProviderConversation: ProviderConversationReader = async (conversationId, options = {}) => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['elevenLabsServerApiKey'] }
  );
  const apiKey = getSettingsValue('elevenLabsServerApiKey', settings);
  if (!apiKey) return { kind: 'unavailable', reason: 'no provider key' };
  return fetchProviderConversation(apiKey, conversationId, options);
};

/** Reads one conversation with `read`; a reader that throws is `unavailable` too. */
export async function lookUpConversation(
  read: ProviderConversationReader,
  conversationId: string,
  timeoutMs: number
): Promise<ProviderConversationLookup> {
  try {
    return await read(conversationId, { timeoutMs });
  } catch (err) {
    return { kind: 'unavailable', reason: err instanceof Error ? err.message : 'lookup threw' };
  }
}

/** Whether the provider's record can no longer change: the call is over and its duration is known. */
export function isConversationFinished(conversation: ProviderConversation): boolean {
  return conversation.status !== 'initiated' && conversation.status !== 'in-progress';
}

/**
 * The span of a conversation the provider says took place, or null when its record cannot decide
 * the bill (nothing connected yet as far as it knows), so the caller falls back to its own rule.
 * A finished record bills its recorded duration. One still running bills from its recorded start to
 * `now`, never less than the duration it already reports.
 */
export function providerBilledSpan(
  conversation: ProviderConversation,
  now: Date
): { startedAt: Date; seconds: number } | null {
  if (conversation.status === 'initiated') return null;
  if (conversation.status === 'in-progress') {
    const running = Math.max(0, Math.floor((now.getTime() - conversation.startedAt.getTime()) / 1000));
    return { startedAt: conversation.startedAt, seconds: Math.max(conversation.durationSeconds, running) };
  }
  return { startedAt: conversation.startedAt, seconds: conversation.durationSeconds };
}
