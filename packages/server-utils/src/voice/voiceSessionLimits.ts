// Upper bound for a single voice call. Credits are reserved against this cap in
// POST /api/voice/v2/sessions and reconciled down to the actual call duration in
// POST /api/voice/v2/sessions/:id/end. Both endpoints import this single source
// so the reserve and the refund can never drift apart.
export const MAX_SESSION_SECONDS = 5 * 60;

// The least a call to an agent whose audio skips our servers is billed for, once its token is out.
export const AGENT_CALL_MINIMUM_SECONDS = 60;

// An agent call is billed from its connect beat, but from no later than this long after its hold
// opens: enough for a microphone prompt and the provider handshake.
export const VOICE_CONNECT_GRACE_SECONDS = 120;

// A call is taken to be still running while its last sign of life is this recent: two client beats
// (RealtimeVoice/callHold.ts, useConversationalVoice.ts) plus the time one takes to arrive.
export const VOICE_CALL_SILENT_AFTER_SECONDS = 75;

/** The latest possible end of an estimated connected-time span. */
export function capEstimatedCallEnd(connectedAt: Date, endedAt: Date): Date {
  const start = connectedAt.getTime();
  return new Date(Math.max(start, Math.min(endedAt.getTime(), start + MAX_SESSION_SECONDS * 1000)));
}

/** When a connected call was last running, as far as its beats and provider turns show, up to the longest call. */
export function observedCallEnd(connectedAt: Date, lastActivityAt: Date | null | undefined, now: Date): Date {
  const lastSeen = lastActivityAt ?? connectedAt;
  const running = now.getTime() - lastSeen.getTime() <= VOICE_CALL_SILENT_AFTER_SECONDS * 1000;
  return capEstimatedCallEnd(connectedAt, running ? now : lastSeen);
}

// Lifetime of an ElevenLabs call's session token, measured from its hold's start: the call cap plus
// headroom for the provider's last turns. The llm-proxy refuses any turn past it, so reconnecting
// onto the same hold can never stretch one reserve past this window.
export const VOICE_SESSION_TOKEN_TTL_SECONDS = MAX_SESSION_SECONDS + 120;

export function voiceSessionTokenExpiresAtMs(holdStartedAt: Date): number {
  return holdStartedAt.getTime() + VOICE_SESSION_TOKEN_TTL_SECONDS * 1000;
}

// Realtime (OpenAI) voice: the hold covers this long a call at worst-case audio rates. Reserved in
// POST /api/ai/voice-sessions; the same rate floors what a call settles for in
// server/websocket/voiceSessionEnded.ts, so client-reported usage can never settle below it.
export const REALTIME_VOICE_RESERVE_USD = 0.77;
export const REALTIME_VOICE_HOLD_SECONDS = 60 * 60;

// A realtime reconnect reuses its hold only while at least this much of the window is left; past
// that it reserves afresh rather than open a session with almost no window to bill against.
export const REALTIME_MIN_REUSE_SECONDS = 60;

// OpenAI's own default lifetime for a realtime client secret (it accepts 10 to 7200 seconds).
export const REALTIME_CLIENT_SECRET_TTL_SECONDS = 10 * 60;
// Leave room for ordinary provider latency; the returned deadline still gates slower responses.
const REALTIME_CLIENT_SECRET_EXPIRY_HEADROOM_SECONDS = 5;

const realtimeHoldSecondsLeft = (holdStartedAt: Date, now: Date) =>
  Math.floor((holdStartedAt.getTime() + REALTIME_VOICE_HOLD_SECONDS * 1000 - now.getTime()) / 1000);

/**
 * Lifetime to mint a realtime client secret with, for a call on the hold opened at `holdStartedAt`:
 * rounded down to the whole seconds left. The caller must also check the returned expires_at:
 * OpenAI anchors this TTL to its own creation time. Expiry only gates starting a session.
 */
export function realtimeClientSecretTtlSeconds(holdStartedAt: Date, now: Date = new Date()): number {
  const secondsLeft = realtimeHoldSecondsLeft(holdStartedAt, now) - REALTIME_CLIENT_SECRET_EXPIRY_HEADROOM_SECONDS;
  return Math.max(10, Math.min(REALTIME_CLIENT_SECRET_TTL_SECONDS, secondsLeft));
}

/**
 * The least a realtime call that has been open `elapsedSeconds` (server clock, from its bootstrap)
 * settles for: the hold's own rate, pro rata, capped at the hold.
 */
export function realtimeCreditsFloor(reservedCredits: number, elapsedSeconds: number): number {
  const clamped = Math.max(0, Math.min(elapsedSeconds, REALTIME_VOICE_HOLD_SECONDS));
  return Math.min(reservedCredits, Math.ceil((reservedCredits * clamped) / REALTIME_VOICE_HOLD_SECONDS));
}

/**
 * Credits actually owed for a call that ran `elapsedSeconds`, given the up-front
 * `reservedCredits` (which covered MAX_SESSION_SECONDS). The cost model is linear
 * in duration, so this is an exact proportional scale, clamped to [0, reserved].
 * The refund owed back to the user is `reservedCredits - this`.
 */
export function creditsForElapsed(reservedCredits: number, elapsedSeconds: number): number {
  const clamped = Math.max(0, Math.min(elapsedSeconds, MAX_SESSION_SECONDS));
  return Math.min(reservedCredits, Math.ceil((reservedCredits * clamped) / MAX_SESSION_SECONDS));
}

/**
 * Whether a voice-session bootstrap request should REUSE the session's existing
 * credit hold rather than reserving (and charging) a fresh one. True only when
 * the client explicitly flags a reconnect AND the session already carries a live
 * reservation (both `voiceReservedCredits` and `voiceSessionStartedAt` set - the
 * state left by a successful first connect, cleared on end-reconciliation).
 *
 * Both bootstrap endpoints (v1 /api/ai/voice-sessions, v2 /api/voice/v2/sessions)
 * call this so a reconnect can't double-charge: each mobile reconnect re-POSTs the
 * endpoint, and without this guard each would burn another full reservation that
 * the single end-reconciliation never refunds. The explicit-flag-plus-live-hold
 * test means a stray flag can never skip a legitimate first-connect charge.
 *
 * Reuse also requires the hold to be the caller's call type: a realtime hold carries
 * `voiceBilledCredits` and settles on its own rate, so an ElevenLabs reconnect reusing it would
 * bill ElevenLabs minutes at the realtime floor (and the reverse). A mismatched hold is settled
 * and a fresh one reserved instead.
 *
 * Reuse also ends with the hold's window (MAX_SESSION_SECONDS, or REALTIME_VOICE_HOLD_SECONDS for a
 * realtime hold): the reserve only covers that long a call, so a later reconnect pays a fresh hold.
 * A realtime hold also stops being reused once less than REALTIME_MIN_REUSE_SECONDS of it is left.
 */
export function shouldReuseVoiceHold(
  isReconnect: boolean | undefined,
  session:
    | { voiceReservedCredits?: number | null; voiceSessionStartedAt?: Date | null; voiceBilledCredits?: number | null }
    | null
    | undefined,
  realtime: boolean,
  now: Date = new Date()
): boolean {
  if (!isReconnect || session?.voiceReservedCredits == null || session?.voiceSessionStartedAt == null) return false;
  if ((session.voiceBilledCredits != null) !== realtime) return false;
  const startedAt = new Date(session.voiceSessionStartedAt);
  if (realtime) return realtimeHoldSecondsLeft(startedAt, now) >= REALTIME_MIN_REUSE_SECONDS;
  return now.getTime() - startedAt.getTime() < MAX_SESSION_SECONDS * 1000;
}
