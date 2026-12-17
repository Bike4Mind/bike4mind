import { FEEDBACK_DIAGNOSTICS_LIMITS, parseFeedbackDiagnostics } from '@bike4mind/common';
import type { FeedbackDiagnosticEntry } from '@bike4mind/common';

/**
 * In-memory ring buffer of the newest client problems, attached to a bug report so staff can see
 * what failed right before it was filed. Never persisted and never sent anywhere else.
 *
 * Privacy: a failed request is recorded as method + route template + status + request id only
 * (no body, no query string, ids in the path replaced), and a console error keeps just the first
 * argument's text, clipped, with any URL or path in it reduced to its route template - later
 * arguments are where objects such as response bodies end up.
 */

const buffer: FeedbackDiagnosticEntry[] = [];

const OPAQUE_SEGMENT =
  /^(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+|(?=.*\d)[A-Za-z0-9_-]{20,})$/i;

/** `/api/sessions/65f...c1/quests?x=1` -> `/api/sessions/:redacted/quests`. Same placeholder as the server's sanitizeFeedbackPagePath. */
export function toRouteTemplate(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url, 'http://placeholder.invalid').pathname;
  } catch {
    pathname = url.split(/[?#]/, 1)[0] ?? '';
  }
  return pathname
    .split('/')
    .map(segment => (OPAQUE_SEGMENT.test(segment) ? ':redacted' : segment))
    .join('/')
    .slice(0, FEEDBACK_DIAGNOSTICS_LIMITS.route);
}

// An absolute URL, or a path that starts a word. Plain prose with a "?" or a "/" inside a word
// ("Why? because", "and/or", "1/2") does not match.
const URL_OR_PATH = /https?:\/\/[^\s'")]+|(?<![\w/])\/[^\s'")]*/g;

function describeMessage(value: unknown): string {
  const raw = value instanceof Error ? `${value.name}: ${value.message}` : typeof value === 'string' ? value : '';
  return raw.replace(URL_OR_PATH, toRouteTemplate).slice(0, FEEDBACK_DIAGNOSTICS_LIMITS.message);
}

export function recordClientDiagnostic(entry: Omit<FeedbackDiagnosticEntry, 'at'> & { at?: number }): void {
  buffer.push({ at: Date.now(), ...entry });
  if (buffer.length > FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries) {
    buffer.splice(0, buffer.length - FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries);
  }
}

export type FailedRequestInput = { method?: string; url?: string; status?: number; requestId?: unknown };

export function recordFailedRequest({ method, url, status, requestId }: FailedRequestInput): void {
  recordClientDiagnostic({
    kind: 'failed_request',
    method: method?.toUpperCase() || 'GET',
    route: url ? toRouteTemplate(url) : undefined,
    status: status ?? 0,
    requestId:
      typeof requestId === 'string' && requestId
        ? requestId.slice(0, FEEDBACK_DIAGNOSTICS_LIMITS.requestId)
        : undefined,
  });
}

/** A validated, capped copy for the report payload; undefined when nothing was captured. */
export function getClientDiagnostics(): FeedbackDiagnosticEntry[] | undefined {
  return parseFeedbackDiagnostics(buffer);
}

export function resetClientDiagnostics(): void {
  buffer.length = 0;
}

let installed = false;

/** Hooks console.error and unhandled rejections once per page load. Idempotent; a no-op off the browser. */
export function installClientDiagnostics(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  const originalConsoleError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    recordClientDiagnostic({ kind: 'console_error', message: describeMessage(args[0]) });
    originalConsoleError(...args);
  };

  window.addEventListener('unhandledrejection', event => {
    recordClientDiagnostic({ kind: 'unhandled_rejection', message: describeMessage(event.reason) });
  });
}
