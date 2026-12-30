const STORAGE_KEY_PREFIX = 'daily-limit-heads-up-dismissed-until';

// Scoped per user, as creditNudgeDismissal.ts is, so a shared browser keeps each person's own dismissal.
const storageKey = (userId: string): string => `${STORAGE_KEY_PREFIX}:${userId}`;

/** True while the note this user dismissed on this browser still covers the same UTC day. */
export function isDailyLimitHeadsUpDismissed(userId: string, resetAt: number): boolean {
  try {
    return window.localStorage.getItem(storageKey(userId)) === String(resetAt);
  } catch {
    return false;
  }
}

/** Keeps the note quiet until `resetAt` (epoch ms), the UTC midnight that ends the current allowance. */
export function dismissDailyLimitHeadsUp(userId: string, resetAt: number): void {
  try {
    window.localStorage.setItem(storageKey(userId), String(resetAt));
  } catch {
    // Storage blocked: the in-memory dismissal still applies for this page load.
  }
}
