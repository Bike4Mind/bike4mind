import { CHECK_STATUSES, type Check, type CheckReport, type CheckStatus } from './types';

export const DEFAULT_CHECK_TIMEOUT_MS = 5_000;
export const MESSAGE_MAX = 500;
export const CHECK_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export interface CheckOptions {
  critical?: boolean;
  timeoutMs?: number;
}

export function defineCheck(name: string, run: Check['run'], options: CheckOptions = {}): Check {
  if (!CHECK_NAME_PATTERN.test(name)) {
    throw new Error(`status-kit: check name "${name}" must match ${CHECK_NAME_PATTERN}`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`status-kit: check "${name}" needs a positive timeoutMs`);
  }
  return { name, critical: options.critical ?? true, timeoutMs, run };
}

export interface HttpCheckOptions extends CheckOptions {
  name: string;
  url: string | URL;
  /** A healthy response slower than this reports degraded. */
  degradedAfterMs?: number;
  /** Defaults to any 2xx. */
  expectStatus?: (status: number) => boolean;
  init?: Omit<RequestInit, 'signal'>;
  fetch?: typeof fetch;
}

export function httpCheck(options: HttpCheckOptions): Check {
  const isHealthy = options.expectStatus ?? ((status: number) => status >= 200 && status < 300);
  return defineCheck(
    options.name,
    async signal => {
      const doFetch = options.fetch ?? globalThis.fetch;
      const started = Date.now();
      const response = await doFetch(options.url, { ...options.init, signal });
      const elapsed = Date.now() - started;
      await response.body?.cancel().catch(() => undefined);
      if (!isHealthy(response.status)) return { status: 'down', message: `HTTP ${response.status}` };
      if (options.degradedAfterMs !== undefined && elapsed > options.degradedAfterMs) {
        return { status: 'degraded', message: `slow response: ${elapsed}ms` };
      }
      return 'ok';
    },
    options
  );
}

class CheckTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`timed out after ${timeoutMs}ms`);
    this.name = 'CheckTimeoutError';
  }
}

function boundedMessage(value: string): string {
  return value.length > MESSAGE_MAX ? value.slice(0, MESSAGE_MAX) : value;
}

function isCheckStatus(value: unknown): value is CheckStatus {
  return typeof value === 'string' && (CHECK_STATUSES as readonly string[]).includes(value);
}

function normalize(result: unknown): { status: CheckStatus; message?: string } {
  if (result === undefined) return { status: 'ok' };
  if (isCheckStatus(result)) return { status: result };
  if (typeof result === 'object' && result !== null && isCheckStatus((result as { status?: unknown }).status)) {
    const { status, message } = result as { status: CheckStatus; message?: unknown };
    return typeof message === 'string' ? { status, message: boundedMessage(message) } : { status };
  }
  return { status: 'down', message: 'check returned an invalid result' };
}

/** Never rejects: a throw, a timeout or an invalid result all report down. */
export async function runCheck(check: Check, clock: () => number = Date.now): Promise<CheckReport> {
  const controller = new AbortController();
  const started = clock();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new CheckTimeoutError(check.timeoutMs));
    }, check.timeoutMs);
  });

  let outcome: { status: CheckStatus; message?: string };
  try {
    const result = await Promise.race([Promise.resolve().then(() => check.run(controller.signal)), timeout]);
    outcome = normalize(result);
  } catch (error) {
    outcome = { status: 'down', message: boundedMessage(error instanceof Error ? error.message : 'check failed') };
  } finally {
    clearTimeout(timer);
  }

  const report: CheckReport = {
    name: check.name,
    status: outcome.status,
    critical: check.critical,
    latencyMs: Math.max(0, clock() - started),
  };
  if (outcome.message !== undefined) report.message = outcome.message;
  return report;
}

export function assertUniqueCheckNames(checks: readonly Check[]): void {
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.name)) throw new Error(`status-kit: duplicate check name "${check.name}"`);
    seen.add(check.name);
  }
}

export async function runChecks(checks: readonly Check[], clock: () => number = Date.now): Promise<CheckReport[]> {
  assertUniqueCheckNames(checks);
  return Promise.all(checks.map(check => runCheck(check, clock)));
}
