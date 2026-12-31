import { z } from 'zod';

const STORAGE_KEY = 'b4m-upgrade-return';
export const UPGRADE_MODEL_STATE_KEY = 'billingUpgradeModel';
export const UPGRADE_RETURN_TTL_MS = 60 * 60 * 1000;

const upgradeModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  sessionId: z.string().nullable(),
});

export type UpgradeModel = z.infer<typeof upgradeModelSchema>;
export type UpgradeModelIntent = UpgradeModel & { userId: string; at: number };

const checkoutSchema = z.object({
  userId: z.string(),
  priceId: z.string(),
  pathname: z.string(),
  checkoutSessionId: z.string().startsWith('cs_'),
  model: upgradeModelSchema.nullable(),
  at: z.number(),
});

type StoredCheckout = z.infer<typeof checkoutSchema>;
export type UpgradeReturn = Pick<StoredCheckout, 'userId' | 'model' | 'checkoutSessionId'>;

function isFresh(at: number, now: number): boolean {
  return at <= now && now - at < UPGRADE_RETURN_TTL_MS;
}

export function isChatCheckoutPath(pathname: string): boolean {
  return /^\/(?:new|notebooks\/[^/]+)\/?$/.test(pathname);
}

/** The model is attached to a single Billing history entry, so other entry points start fresh. */
export function readUpgradeModel(userId: string, now = Date.now()): UpgradeModel | null {
  const result = upgradeModelSchema
    .extend({ userId: z.string(), at: z.number() })
    .safeParse(window.history.state?.[UPGRADE_MODEL_STATE_KEY]);
  if (!result.success || result.data.userId !== userId || !isFresh(result.data.at, now)) return null;
  const { id, name, sessionId } = result.data;
  return { id, name, sessionId };
}

export function markUpgradeCheckoutStarted(checkout: Omit<StoredCheckout, 'at'>, now = Date.now()): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...checkout, at: now }));
  } catch {
    // Storage can be unavailable. The return then uses Billing's usual confirmation.
  }
}

export function clearUpgradeCheckout(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable.
  }
}

/** Consumes this tab's checkout once, even when the return belongs to a different checkout. */
export function takeUpgradeReturn(checkoutSessionId: string | null, pathname: string, now = Date.now()) {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    clearUpgradeCheckout();
    const result = checkoutSchema.safeParse(raw ? JSON.parse(raw) : null);
    if (!result.success) return null;
    const checkout = result.data;
    return checkout.checkoutSessionId === checkoutSessionId &&
      checkout.pathname === pathname &&
      isFresh(checkout.at, now)
      ? checkout
      : null;
  } catch {
    return null;
  }
}
