import { API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE, DAILY_FREE_LIMIT_REACHED_ERROR_CODE } from '@bike4mind/common';
import type { TransportResponse } from './transport/types';

/** Seconds from a `Retry-After` header (delta-seconds or HTTP date); null when absent or unreadable. */
export function parseRetryAfter(headers: Record<string, string>, now = Date.now()): number | null {
  const raw = headers['retry-after']?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Math.max(1, Number(raw));
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(1, Math.ceil((at - now) / 1000));
}

/** Rounded up, so a caller that waits this long is never early. */
function roughDuration(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  const [count, unit] = minutes < 90 ? [minutes, 'minute'] : [Math.ceil(seconds / 3600), 'hour'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/**
 * What to do about a 429, for every tool without wording of its own. A daily limit can take hours to reset, so it
 * must not read as the per-minute one. The server's message is passed on when it says how to lift the limit
 * (`upgradeUrl`); that message already names the reset time.
 */
export function rateLimitMessage(res: TransportResponse): string {
  const body = (res.json ?? {}) as { error?: unknown; errorCode?: unknown; upgradeUrl?: unknown };
  const message = typeof body.error === 'string' ? body.error.trim() : '';
  if (message && typeof body.upgradeUrl === 'string' && body.upgradeUrl) return message;

  const seconds = parseRetryAfter(res.headers);
  const reset = `It resets in ${seconds === null ? 'up to a day' : `about ${roughDuration(seconds)}`}; retrying sooner will not help.`;
  if (body.errorCode === API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE)
    return `This key has reached its daily request limit. ${reset}`;
  // Which daily allowance ran out (free tier, or the low-cost models only) is known only from the server's message.
  if (body.errorCode === DAILY_FREE_LIMIT_REACHED_ERROR_CODE)
    return `${message.replace(/\.+$/, '') || 'The daily free allowance is used up'}. ${reset}`;
  return 'Rate limited. Wait a minute, then try again.';
}
