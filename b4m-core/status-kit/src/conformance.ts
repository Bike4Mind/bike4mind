import { aggregate } from './aggregate';
import { CHECK_NAME_PATTERN } from './checks';
import type { StatusHandler } from './handler';
import { parseStatusResponse } from './parse';
import { STATUS_KIT_SCHEMA_VERSION, type OverallStatus } from './types';

// The rules checked here are written out in CONTRACT.md; keep the two in sync.

export const DEFAULT_CONFORMANCE_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;
const IN_PROCESS_URL = 'https://status-kit.invalid/api/status';
const WRONG_TOKEN = 'status-kit-conformance-wrong-token';
const ANONYMOUS_KEYS = ['checkedAt', 'schemaVersion', 'status'];

export type ConformanceOutcome = 'pass' | 'fail' | 'skip';

export interface ConformanceResult {
  name: string;
  outcome: ConformanceOutcome;
  /** Why it failed or was skipped. */
  message?: string;
}

export interface ConformanceReport {
  ok: boolean;
  results: ConformanceResult[];
  failures: ConformanceResult[];
}

export interface ConformanceOptions {
  /** A deployed endpoint URL, or the handler itself for an in-process run. */
  target: string | URL | StatusHandler;
  /** Unlocks the detailed-tier checks; without it they are skipped. */
  detailToken?: string;
  /** Per request. */
  timeoutMs?: number;
  /** The oldest `checkedAt` accepted, allowing for the handler cache and any CDN in front of it. */
  maxAgeMs?: number;
  fetch?: typeof fetch;
  clock?: () => number;
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
}

function httpStatusFor(status: OverallStatus): number {
  return status === 'major_outage' ? 503 : 200;
}

async function exchange(
  options: ConformanceOptions,
  method: string,
  headers: Record<string, string>
): Promise<Reply | string> {
  const { target } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFORMANCE_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const request = new Request(typeof target === 'function' ? IN_PROCESS_URL : target, {
      method,
      headers,
      // A hub probe does not follow redirects, so one is reported rather than followed.
      redirect: 'manual',
      signal: controller.signal,
    });
    const send = async (): Promise<Reply> => {
      const response =
        typeof target === 'function' ? await target(request) : await (options.fetch ?? globalThis.fetch)(request);
      return { status: response.status, headers: response.headers, text: await response.text() };
    };
    return await Promise.race([send(), timeout]);
  } catch (error) {
    return `${method} failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    clearTimeout(timer);
  }
}

function statusLineProblem(reply: Reply, expected: readonly number[]): string | undefined {
  if (reply.status >= 300 && reply.status < 400) {
    return `redirected (HTTP ${reply.status}) to ${reply.headers.get('location') ?? 'nowhere'}; point at the final URL`;
  }
  if (!expected.includes(reply.status)) return `HTTP ${reply.status}, expected ${expected.join(' or ')}`;
  return undefined;
}

function headerProblems(reply: Reply): string[] {
  const problems: string[] = [];
  if (!/^application\/json\b/i.test(reply.headers.get('content-type') ?? '')) {
    problems.push('content-type is not application/json');
  }
  if (!/\bno-store\b/i.test(reply.headers.get('cache-control') ?? '')) problems.push('cache-control lacks no-store');
  return problems;
}

function bodyProblems(reply: Reply, tier: 'anonymous' | 'detailed', now: number, maxAgeMs: number): string[] {
  let body: unknown;
  try {
    body = JSON.parse(reply.text);
  } catch {
    return ['body is not JSON'];
  }
  const parsed = parseStatusResponse(body);
  if (!parsed.ok) return [`the hub parser rejects the body: ${parsed.error}`];

  const problems: string[] = [];
  const { value } = parsed.status;
  if (tier === 'anonymous') {
    const extra = Object.keys(body as object).filter(key => !ANONYMOUS_KEYS.includes(key));
    if (extra.length) problems.push(`anonymous body has keys beyond ${ANONYMOUS_KEYS.join(', ')}: ${extra.join(', ')}`);
  } else if (parsed.status.tier !== 'detailed') {
    problems.push('the detail token did not unlock the detailed tier');
  } else {
    const { checks } = parsed.status.value;
    const names = checks.map(check => check.name);
    const badNames = names.filter(name => !CHECK_NAME_PATTERN.test(name));
    if (badNames.length) problems.push(`check names must match ${CHECK_NAME_PATTERN}: ${badNames.join(', ')}`);
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
    if (duplicates.length) problems.push(`duplicate check names: ${[...new Set(duplicates)].join(', ')}`);
    const expected = aggregate(checks);
    if (expected !== value.status) problems.push(`status is ${value.status} but its checks aggregate to ${expected}`);
  }

  if (value.schemaVersion > STATUS_KIT_SCHEMA_VERSION) {
    problems.push(`schemaVersion ${value.schemaVersion} is newer than this kit (${STATUS_KIT_SCHEMA_VERSION})`);
  }
  if (reply.status !== httpStatusFor(value.status)) {
    problems.push(`HTTP ${reply.status} for ${value.status}, expected ${httpStatusFor(value.status)}`);
  }
  const age = now - Date.parse(value.checkedAt);
  if (age > maxAgeMs) problems.push(`checkedAt is ${Math.round(age / 1000)}s old, over ${maxAgeMs / 1000}s`);
  if (age < -MAX_CLOCK_SKEW_MS) problems.push(`checkedAt is ${Math.round(-age / 1000)}s in the future`);
  return problems;
}

function verdict(name: string, problems: string[]): ConformanceResult {
  return problems.length ? { name, outcome: 'fail', message: problems.join('; ') } : { name, outcome: 'pass' };
}

/**
 * Checks a status endpoint against the status-kit contract. Pass a URL to check a deployment, or the
 * handler to check it in-process from a unit test. Requests run one at a time; never rejects.
 */
export async function runConformance(options: ConformanceOptions): Promise<ConformanceReport> {
  const clock = options.clock ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const results: ConformanceResult[] = [];

  const scenario = async (
    name: string,
    method: string,
    headers: Record<string, string>,
    judge: (reply: Reply) => string[]
  ): Promise<void> => {
    const reply = await exchange(options, method, headers);
    results.push(verdict(name, typeof reply === 'string' ? [reply] : judge(reply)));
  };

  let anonymousStatus: number | undefined;
  const judgeStatus =
    (tier: 'anonymous' | 'detailed') =>
    (reply: Reply): string[] => {
      if (tier === 'anonymous') anonymousStatus = reply.status;
      const line = statusLineProblem(reply, [200, 503]);
      if (line) return [line];
      return [...headerProblems(reply), ...bodyProblems(reply, tier, clock(), maxAgeMs)];
    };

  await scenario('anonymous GET returns only status, checkedAt and schemaVersion', 'GET', {}, judgeStatus('anonymous'));

  await scenario('HEAD answers without a body', 'HEAD', {}, reply => {
    const line = statusLineProblem(reply, [200, 503]);
    if (line) return [line];
    const problems: string[] = [];
    if (anonymousStatus !== undefined && reply.status !== anonymousStatus) {
      problems.push(`HEAD answered HTTP ${reply.status} but GET answered ${anonymousStatus}`);
    }
    if (reply.text !== '') problems.push('HEAD response has a body');
    return problems;
  });

  await scenario('other methods get 405', 'POST', {}, reply => {
    const line = statusLineProblem(reply, [405]);
    if (line) return [line];
    const allowed = (reply.headers.get('allow') ?? '').split(',').map(method => method.trim().toUpperCase());
    return allowed.includes('GET') && allowed.includes('HEAD') ? [] : ['405 lacks Allow: GET, HEAD'];
  });

  const expect401 = (reply: Reply): string[] => {
    const line = statusLineProblem(reply, [401]);
    if (!line) return [];
    return [`${line}; a bad token must be refused, not downgraded to the anonymous tier`];
  };
  await scenario('a wrong detail token gets 401', 'GET', { authorization: `Bearer ${WRONG_TOKEN}` }, expect401);
  await scenario('a non-Bearer authorization gets 401', 'GET', { authorization: 'Basic c3RhdHVzOmtpdA==' }, expect401);

  const detailedName = 'the detail token unlocks consistent per-check reports';
  if (options.detailToken) {
    await scenario(detailedName, 'GET', { authorization: `Bearer ${options.detailToken}` }, judgeStatus('detailed'));
  } else {
    results.push({ name: detailedName, outcome: 'skip', message: 'no detail token given' });
  }

  const failures = results.filter(result => result.outcome === 'fail');
  return { ok: failures.length === 0, results, failures };
}
