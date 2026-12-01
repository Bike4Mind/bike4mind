/**
 * Decides when an open websocket connection sends `reauth_connection`.
 *
 * A reauth makes the server drop and rebuild every subscription the connection holds. Tabs of one
 * browser share their access token, and each tab's page load hands a new one to all the others, so
 * "the token changed" is not a reason to reauth by itself. A token from the same session is sent
 * when the connection's own credential is about to lapse; anything else is sent at once.
 *
 * The tab's token is otherwise renewed only after it has expired, which would leave every
 * connection of a browser lapsed at the same moment. So a connection with nothing worth sending
 * asks for a new token shortly before its credential lapses, and each connection then sends it at
 * its own point in the lead window.
 */

/** A same-session token is sent this long before the connection's credential expires, picked at
 *  random in the range so tabs holding the same token do not all reauth in the same second. */
export const REAUTH_LEAD_MIN_MS = 30_000;
export const REAUTH_LEAD_MAX_MS = 180_000;
/** A same-session token that outlives the held credential by less than this share of its own
 *  lifetime is held back while the tab can still be asked for a better one: a reauth should buy
 *  most of a token's life, not the tail of one issued a while ago. */
export const REAUTH_MIN_GAIN_SHARE = 0.5;
/** The least that share may come to, and the whole margin for a token that does not say when it
 *  was issued. Above the lead window, so a connection is not due again as soon as it is confirmed. */
export const REAUTH_MIN_GAIN_MS = 5 * 60_000;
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

const randomLeadMs = () => REAUTH_LEAD_MIN_MS + Math.random() * (REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS);

const minGainMs = (expMs: number, iatMs: number | null) =>
  iatMs === null ? REAUTH_MIN_GAIN_MS : Math.max(REAUTH_MIN_GAIN_MS, (expMs - iatMs) * REAUTH_MIN_GAIN_SHARE);

/**
 * `requestToken` asks the tab to renew its access token and settles when the attempt is over; the
 * token itself comes back through `tokenChanged`. It is called once per credential a connection
 * holds, reconnects included.
 */
export function createReauthScheduler(
  send: (accessToken: string) => void,
  requestToken?: () => Promise<unknown>
): ReauthScheduler {
  let open = false;
  let connectionToken: string | null = null;
  let latestToken: string | null = null;
  let sentToken: string | null = null;
  let failures = 0;
  let retryNotBefore = 0;
  let plannedAt: number | null = null;
  let requestAt: number | null = null;
  let renewal: { forToken: string | null; settled: boolean } | null = null;
  // How far this clock runs behind the server's, read off a token as it arrives (it was issued a
  // moment ago). Expiry is the server's call, so a slow clock must not make a send late. A fast
  // clock only makes it early, which costs nothing, so it is not corrected.
  let clockLagMs = 0;
  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  let requestTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSendTimer = () => {
    if (sendTimer !== undefined) clearTimeout(sendTimer);
    sendTimer = undefined;
  };
  const clearConfirmTimer = () => {
    if (confirmTimer !== undefined) clearTimeout(confirmTimer);
    confirmTimer = undefined;
  };
  const clearRequestTimer = () => {
    if (requestTimer !== undefined) clearTimeout(requestTimer);
    requestTimer = undefined;
  };

  const worthSending = () => {
    if (!latestToken || latestToken === connectionToken) return false;
    const held = readClaims(connectionToken);
    const latest = readClaims(latestToken);
    if (held.sid === null || held.sid !== latest.sid || held.expMs === null || latest.expMs === null) return true;
    if (latest.expMs - held.expMs >= minGainMs(latest.expMs, latest.iatMs)) return true;
    if (latest.expMs <= held.expMs) return false;
    // Little to gain. Once the credential has lapsed, any token that is still good is sent.
    const now = Date.now();
    if (now >= held.expMs - clockLagMs) return latest.expMs - clockLagMs > now;
    // Before that it is held back only while a better one can still be had.
    return !requestToken || (renewal?.forToken === connectionToken && renewal.settled);
  };

  // Runs when nothing is worth sending: asks for a new token inside the lead window, and wakes
  // the plan when the credential lapses in case the answer is still out by then.
  const planRequest = () => {
    if (!latestToken) return;
    const held = readClaims(connectionToken);
    if (held.sid === null || held.expMs === null) return;
    const lapsesAt = held.expMs - clockLagMs;
    const now = Date.now();
    // Once the credential has lapsed the tab's own check renews the token.
    if (now >= lapsesAt) return;
    const wakeAtLapse = () => {
      if (latestToken !== connectionToken) requestTimer = setTimeout(plan, lapsesAt - now);
    };
    if (!requestToken || renewal?.forToken === connectionToken) return wakeAtLapse();
    requestAt ??= lapsesAt - randomLeadMs();
    if (requestAt > now) {
      requestTimer = setTimeout(plan, requestAt - now);
      return;
    }
    const asked = { forToken: connectionToken, settled: false };
    renewal = asked;
    const settle = () => {
      asked.settled = true;
      if (renewal === asked) plan();
    };
    requestToken().then(settle, settle);
    wakeAtLapse();
  };

  const sendNow = () => {
    sendTimer = undefined;
    plannedAt = null;
    if (!open || !latestToken || !worthSending()) return;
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
    clearRequestTimer();
    // One request at a time: its answer, or the wait for one running out, plans the next.
    if (!open || confirmTimer !== undefined) {
      plannedAt = null;
      return;
    }
    if (!worthSending()) {
      plannedAt = null;
      planRequest();
      return;
    }
    const now = Date.now();
    const held = readClaims(connectionToken);
    const sameSession = held.sid !== null && held.sid === readClaims(latestToken).sid;
    let at = now;
    if (sameSession && held.expMs !== null) {
      at = Math.max(held.expMs - clockLagMs - randomLeadMs(), now + Math.random() * REAUTH_OVERDUE_JITTER_MS);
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
    clearRequestTimer();
    sentToken = null;
    failures = 0;
    retryNotBefore = 0;
    plannedAt = null;
    requestAt = null;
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
