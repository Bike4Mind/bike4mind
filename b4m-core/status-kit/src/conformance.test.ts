import { describe, expect, it } from 'vitest';
import { defineCheck } from './checks';
import { runConformance, type ConformanceReport } from './conformance';
import { createStatusHandler, type StatusHandler } from './handler';

const TOKEN = 'conformance-test-token';
const NOW = Date.parse('2026-12-04T10:00:00.000Z');
const clock = () => NOW;

function kitHandler(): StatusHandler {
  return createStatusHandler({
    checks: [defineCheck('db', () => 'ok'), defineCheck('search', () => 'degraded', { critical: false })],
    detailToken: TOKEN,
    clock,
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

function outcomes(report: ConformanceReport): Record<string, string> {
  return Object.fromEntries(report.results.map(result => [result.name, result.outcome]));
}

function failureText(report: ConformanceReport): string {
  return report.failures.map(failure => failure.message).join('\n');
}

describe('runConformance', () => {
  it('passes the kit handler in-process in both tiers', async () => {
    const report = await runConformance({ target: kitHandler(), detailToken: TOKEN, clock });
    expect(report.failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(6);
    expect(report.results.every(result => result.outcome === 'pass')).toBe(true);
  });

  it('passes a major outage that answers 503', async () => {
    const handler = createStatusHandler({
      checks: [
        defineCheck('db', () => {
          throw new Error('connection refused');
        }),
      ],
      detailToken: TOKEN,
      clock,
    });
    const report = await runConformance({ target: handler, detailToken: TOKEN, clock });
    expect(report.failures).toEqual([]);
  });

  it('skips the detailed tier without a token', async () => {
    const report = await runConformance({ target: kitHandler(), clock });
    expect(report.ok).toBe(true);
    const skipped = report.results.filter(result => result.outcome === 'skip');
    expect(skipped).toHaveLength(1);
    expect(skipped[0].message).toBe('no detail token given');
  });

  it('checks a URL through the given fetch', async () => {
    const handler = kitHandler();
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const request = input as Request;
      seen.push(`${request.method} ${request.url}`);
      return handler(request);
    }) as typeof fetch;
    const report = await runConformance({
      target: 'https://product.test/api/status',
      detailToken: TOKEN,
      fetch: fetchImpl,
      clock,
    });
    expect(report.failures).toEqual([]);
    expect(seen).toContain('GET https://product.test/api/status');
    expect(seen).toContain('HEAD https://product.test/api/status');
  });

  it('fails an anonymous body with extra keys', async () => {
    const handler: StatusHandler = async request =>
      request.method === 'GET' && !request.headers.has('authorization')
        ? jsonResponse({
            status: 'operational',
            checkedAt: new Date(NOW).toISOString(),
            schemaVersion: 1,
            version: '1.2.3',
          })
        : kitHandler()(request);
    const report = await runConformance({ target: handler, clock });
    expect(report.ok).toBe(false);
    expect(failureText(report)).toMatch(/keys beyond .*: version/);
  });

  it('fails an endpoint that downgrades a wrong token instead of refusing it', async () => {
    const lenient = createStatusHandler({ checks: [defineCheck('db', () => 'ok')], clock });
    const handler: StatusHandler = request => lenient(new Request(request.url, { method: request.method }));
    const report = await runConformance({ target: handler, clock });
    expect(outcomes(report)['a wrong detail token gets 401']).toBe('fail');
    expect(outcomes(report)['a non-Bearer authorization gets 401']).toBe('fail');
    expect(failureText(report)).toMatch(/not downgraded/);
  });

  it('fails a major outage answered with 200, and a status that disagrees with its checks', async () => {
    const detailed = {
      status: 'major_outage',
      checkedAt: new Date(NOW).toISOString(),
      schemaVersion: 1,
      checks: [{ name: 'db', status: 'ok', critical: true, latencyMs: 3 }],
    };
    const handler: StatusHandler = async request => {
      const auth = request.headers.get('authorization');
      if (request.method === 'POST') return new Response(null, { status: 405 });
      if (auth === `Bearer ${TOKEN}`) return jsonResponse(detailed);
      if (auth) return jsonResponse({ error: 'unauthorized' }, 401);
      const { checks: _checks, ...anonymous } = detailed;
      return request.method === 'HEAD' ? new Response(null, { status: 200 }) : jsonResponse(anonymous);
    };
    const report = await runConformance({ target: handler, detailToken: TOKEN, clock });
    expect(failureText(report)).toMatch(/HTTP 200 for major_outage, expected 503/);
    expect(failureText(report)).toMatch(/aggregate to operational/);
  });

  it('fails a token that does not unlock the detailed tier', async () => {
    const handler: StatusHandler = request => kitHandler()(new Request(request.url, { method: request.method }));
    const report = await runConformance({ target: handler, detailToken: TOKEN, clock });
    expect(outcomes(report)['the detail token unlocks consistent per-check reports']).toBe('fail');
    expect(failureText(report)).toMatch(/did not unlock the detailed tier/);
  });

  it('fails a stale checkedAt, missing headers and a newer schemaVersion', async () => {
    const handler: StatusHandler = async () =>
      new Response(
        JSON.stringify({
          status: 'operational',
          checkedAt: new Date(NOW - 10 * 60_000).toISOString(),
          schemaVersion: 2,
        }),
        { status: 200, headers: { 'content-type': 'text/plain' } }
      );
    const report = await runConformance({ target: handler, clock });
    const text = failureText(report);
    expect(text).toMatch(/content-type is not application\/json/);
    expect(text).toMatch(/cache-control lacks no-store/);
    expect(text).toMatch(/schemaVersion 2 is newer/);
    expect(text).toMatch(/checkedAt is 600s old/);
  });

  it('reports a redirect, a non-JSON body and an unparseable body', async () => {
    const redirect: StatusHandler = async () =>
      new Response(null, { status: 301, headers: { location: 'https://product.test/status' } });
    expect(failureText(await runConformance({ target: redirect, clock }))).toMatch(
      /redirected \(HTTP 301\) to https:\/\/product.test\/status/
    );

    const html: StatusHandler = async () => jsonResponse('ignored', 200);
    const notJson: StatusHandler = async request =>
      request.method === 'GET'
        ? new Response('<html>', { headers: { 'content-type': 'application/json' } })
        : html(request);
    expect(failureText(await runConformance({ target: notJson, clock }))).toMatch(/body is not JSON/);

    const invalid: StatusHandler = async () => jsonResponse({ status: 'fine', checkedAt: 'now', schemaVersion: 1 });
    expect(failureText(await runConformance({ target: invalid, clock }))).toMatch(
      /hub parser rejects the body: status is invalid/
    );
  });

  it('times out a hanging endpoint and a throwing fetch without rejecting', async () => {
    const hanging: StatusHandler = () => new Promise<Response>(() => undefined);
    const report = await runConformance({ target: hanging, timeoutMs: 20, clock });
    expect(report.ok).toBe(false);
    expect(report.failures).toHaveLength(5);
    expect(failureText(report)).toMatch(/no answer within 20ms/);

    const failingFetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const refused = await runConformance({ target: 'https://product.test/api/status', fetch: failingFetch, clock });
    expect(failureText(refused)).toMatch(/GET failed: fetch failed/);
  });

  it('fails POST answered 200, a 405 without Allow, and HEAD that differs from GET or has a body', async () => {
    const real = kitHandler();
    const wrongPost: StatusHandler = request =>
      request.method === 'POST' ? Promise.resolve(jsonResponse({}, 200)) : real(request);
    const wrongPostReport = await runConformance({ target: wrongPost, clock });
    expect(outcomes(wrongPostReport)['other methods get 405']).toBe('fail');

    const bareMethodNotAllowed: StatusHandler = async request =>
      request.method === 'POST' ? new Response(null, { status: 405 }) : real(request);
    const bareReport = await runConformance({ target: bareMethodNotAllowed, clock });
    expect(failureText(bareReport)).toMatch(/405 lacks Allow: GET, HEAD/);

    const headWithBody: StatusHandler = async request =>
      request.method === 'HEAD' ? jsonResponse({ status: 'operational' }) : real(request);
    const bodyReport = await runConformance({ target: headWithBody, clock });
    expect(outcomes(bodyReport)['HEAD answers without a body']).toBe('fail');
    expect(failureText(bodyReport)).toMatch(/HEAD response has a body/);

    const headDiffers: StatusHandler = async request =>
      request.method === 'HEAD' ? new Response(null, { status: 503 }) : real(request);
    expect(failureText(await runConformance({ target: headDiffers, clock }))).toMatch(
      /HEAD answered HTTP 503 but GET answered 200/
    );
  });

  it('fails a non-Bearer authorization that is downgraded, and turns a throwing handler into a failure', async () => {
    const real = kitHandler();
    const basicDowngrade: StatusHandler = request =>
      request.headers.get('authorization')?.startsWith('Basic ')
        ? real(new Request(request.url, { method: request.method }))
        : real(request);
    const downgrade = await runConformance({ target: basicDowngrade, clock });
    expect(outcomes(downgrade)['a non-Bearer authorization gets 401']).toBe('fail');
    expect(outcomes(downgrade)['a wrong detail token gets 401']).toBe('pass');

    const throwing: StatusHandler = async () => {
      throw new Error('handler exploded');
    };
    const report = await runConformance({ target: throwing, clock });
    expect(report.ok).toBe(false);
    expect(failureText(report)).toMatch(/handler exploded/);
  });
});
