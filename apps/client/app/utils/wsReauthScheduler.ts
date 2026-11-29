/**
 * Decides when an open websocket connection sends `reauth_connection`.
 *
 * A reauth makes the server drop and rebuild every subscription the connection holds. Tabs of one
 * browser share their access token, and each tab's page load hands a new one to all the others, so
 * "the token changed" is not a reason to reauth by itself. A token from the same session is sent
 * when the connection's own credential is about to lapse; anything else is sent at once.
 */

/** A same-session token is sent this long before the connection's credential expires, picked at
 *  random in the range so tabs holding the same token do not all reauth in the same second. */
export const REAUTH_LEAD_MIN_MS = 30_000;
export const REAUTH_LEAD_MAX_MS = 180_000;
/** Spread for a connection whose credential has already lapsed when the new token arrives. */
export const REAUTH_OVERDUE_JITTER_MS = 5_000;
/** Longer than the server handler may run, so an answer still in flight is not mistaken for none. */
export const REAUTH_CONFIRM_TIMEOUT_MS = 45_000;
export const REAUTH_RETRY_BASE_MS = 30_000;
export const REAUTH_RETRY_MAX_MS = 5 * 60_000;

export interface ReauthScheduler {
  /** The socket is open, authenticated by `connectionToken` (the one its ticket was minted with). */
  opened(connectionToken: string | null): void;
  /** This tab now holds `token` (null once signed out). */
  tokenChanged(token: string | null): void;
  /** The server answered the last reauth: the connection now runs on the token that was sent. */
  confirmed(): void;
  closed(): void;
}

const NO_CLAIMS = { sid: null, expMs: null, iatMs: null };

/** Unverified read of the claims the schedule needs; the server verifies the token itself. */
function readClaims(token: string | null): { sid: string | null; expMs: number | null; iatMs: number | null } {
  try {
    const parts = token?.split('.') ?? [];
    if (parts.length !== 3) return NO_CLAIMS;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as {
      sid?: unknown;
      exp?: unknown;
      iat?: unknown;
    };
    return {
      sid: typeof payload.sid === 'string' ? payload.sid : null,
      expMs: typeof payload.exp === 'number' ? payload.exp * 1000 : null,
      iatMs: typeof payload.iat === 'number' ? payload.iat * 1000 : null,
    };
  } catch {
    return NO_CLAIMS;
  }
}

const retryDelayMs = (failures: number) =>
  Math.min(REAUTH_RETRY_BASE_MS * 2 ** (failures - 1), REAUTH_RETRY_MAX_MS) * (0.5 + Math.random() / 2);

export function createReauthScheduler(send: (accessToken: string) => void): ReauthScheduler {
  let open = false;
  let connectionToken: string | null = null;
  let latestToken: string | null = null;
  let sentToken: string | null = null;
  let failures = 0;
  let retryNotBefore = 0;
  let plannedAt: number | null = null;
  // How far this clock runs behind the server's, read off a token as it arrives (it was issued a
  // moment ago). Expiry is the server's call, so a slow clock must not make a send late. A fast
  // clock only makes it early, which costs nothing, so it is not corrected.
  let clockLagMs = 0;
  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSendTimer = () => {
    if (sendTimer !== undefined) clearTimeout(sendTimer);
    sendTimer = undefined;
  };
  const clearConfirmTimer = () => {
    if (confirmTimer !== undefined) clearTimeout(confirmTimer);
    confirmTimer = undefined;
  };

  const sendNow = () => {
    sendTimer = undefined;
    plannedAt = null;
    if (!open || !latestToken || latestToken === connectionToken) return;
    sentToken = latestToken;
    send(latestToken);
    confirmTimer = setTimeout(() => {
      confirmTimer = undefined;
      failures += 1;
      retryNotBefore = Date.now() + retryDelayMs(failures);
      plan();
    }, REAUTH_CONFIRM_TIMEOUT_MS);
  };

  const plan = () => {
    clearSendTimer();
    // One request at a time: its answer, or the wait for one running out, plans the next.
    if (!open || confirmTimer !== undefined || !latestToken || latestToken === connectionToken) {
      plannedAt = null;
      return;
    }
    const now = Date.now();
    const held = readClaims(connectionToken);
    const sameSession = held.sid !== null && held.sid === readClaims(latestToken).sid;
    let at = now;
    if (sameSession && held.expMs !== null) {
      const lead = REAUTH_LEAD_MIN_MS + Math.random() * (REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS);
      at = Math.max(held.expMs - clockLagMs - lead, now + Math.random() * REAUTH_OVERDUE_JITTER_MS);
      // A further token must not push back a send that is already planned.
      if (plannedAt !== null) at = Math.min(at, plannedAt);
    }
    plannedAt = at;
    at = Math.max(at, retryNotBefore);
    if (at <= now) sendNow();
    else sendTimer = setTimeout(sendNow, at - now);
  };

  const reset = () => {
    clearSendTimer();
    clearConfirmTimer();
    sentToken = null;
    failures = 0;
    retryNotBefore = 0;
    plannedAt = null;
  };

  return {
    opened(token) {
      if (open && connectionToken === token) return;
      reset();
      open = true;
      connectionToken = token;
      plan();
    },
    tokenChanged(token) {
      latestToken = token;
      const { iatMs } = readClaims(token);
      if (iatMs !== null) clockLagMs = Math.max(0, iatMs - Date.now());
      plan();
    },
    confirmed() {
      if (!sentToken) return;
      const accepted = sentToken;
      reset();
      connectionToken = accepted;
      plan();
    },
    closed() {
      reset();
      open = false;
      connectionToken = null;
    },
  };
}
