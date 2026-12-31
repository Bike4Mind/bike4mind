import { API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE, DAILY_FREE_LIMIT_REACHED_ERROR_CODE } from '@bike4mind/common';
import { z } from 'zod';
import type { TransportResponse } from './transport/types';

const HTTP_DATE = /^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4}|[a-z]{6,9}, \d{2}-[a-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/i;
const ASCTIME_DATE = /^[a-z]{3} [a-z]{3} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/i;
const upgradeUrlSchema = z.url({ protocol: /^https?$/ });

/** Seconds from a `Retry-After` header (delta-seconds or HTTP date); null when absent or unreadable. */
export function parseRetryAfter(headers: Record<string, string>, now = Date.now()): number | null {
  const raw = headers['retry-after']?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) ? Math.max(1, seconds) : null;
  }
  // Date.parse also accepts strings such as '-1' and '1.5'. Require an HTTP-date before using it.
  const asctime = ASCTIME_DATE.test(raw);
  if (!asctime && !HTTP_DATE.test(raw)) return null;
  const at = Date.parse(asctime ? `${raw} GMT` : raw);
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
  if (message && upgradeUrlSchema.safeParse(body.upgradeUrl).success) return message;

  const seconds = parseRetryAfter(res.headers);
  const reset = `It resets in ${seconds === null ? 'up to a day' : `about ${roughDuration(seconds)}`}; retrying sooner will not help.`;
  if (body.errorCode === API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE)
    return `This key has reached its daily request limit. ${reset}`;
  // Which daily allowance ran out (free tier, or the low-cost models only) is known only from the server's message.
  if (body.errorCode === DAILY_FREE_LIMIT_REACHED_ERROR_CODE)
    return `${message.replace(/\.+$/, '') || 'The daily free allowance is used up'}. ${reset}`;
  // An hourly limit names its wait too; up to a minute reads as the per-minute limit.
  const wait = seconds !== null && seconds > 60 ? `about ${roughDuration(seconds)}` : 'a minute';
  return `Rate limited. Wait ${wait}, then try again.`;
}

/** The default refusal text for tools without wording of their own. */
export function unexpectedStatus(res: TransportResponse, action: string): string {
  if (res.status === 429) return rateLimitMessage(res);
  return `${action} failed with HTTP ${res.status}. Try again shortly.`;
}
