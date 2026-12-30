/**
 * What the buyer was doing when they left for Stripe, so the return can pick it up again. In sessionStorage because
 * the redirect is a full page load in the same tab; a purchase finished in another tab has no chat to go back to.
 */
const STORAGE_KEY = 'b4m-upgrade-return';
export const UPGRADE_RETURN_TTL_MS = 60 * 60 * 1000;

/** The locked model that opened the plans, and the chat it was clicked in (null for a chat not started yet). */
export type UpgradeModel = { id: string; name: string; sessionId: string | null };

export type UpgradeReturn = { userId: string; model: UpgradeModel | null };

type StoredReturn = UpgradeReturn & { at: number; checkoutStarted: boolean };

function read(now: number): StoredReturn | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const stored = raw ? (JSON.parse(raw) as StoredReturn) : null;
    return stored && now - stored.at < UPGRADE_RETURN_TTL_MS ? stored : null;
  } catch {
    return null;
  }
}

function write(value: StoredReturn): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Storage blocked: the return falls back to the billing page.
  }
}

/** Remember the locked model the user is upgrading for, or that they opened the plans without one. */
export function rememberUpgradeModel(userId: string | undefined, model: UpgradeModel | null, now = Date.now()): void {
  if (userId) write({ userId, model, at: now, checkoutStarted: false });
}

/** Note that this user is leaving for a Professional checkout from this tab. */
export function markUpgradeCheckoutStarted(userId: string | undefined, now = Date.now()): void {
  if (!userId) return;
  const stored = read(now);
  write({ userId, model: stored?.userId === userId ? stored.model : null, at: now, checkoutStarted: true });
}

/** The upgrade this tab left for, removed as it is read. Null when this tab started none. */
export function takeUpgradeReturn(now = Date.now()): UpgradeReturn | null {
  const stored = read(now);
  if (!stored?.checkoutStarted) return null;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // It was just read, so this only fails if storage was blocked in between; the TTL bounds it.
  }
  return { userId: stored.userId, model: stored.model };
}
