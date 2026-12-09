import { describe, expect, it, vi } from 'vitest';
import { defineCheck } from './checks';
import { createStatusHandler } from './handler';
import { parseStatusResponse } from './parse';
import type { Check } from './types';

const TOKEN = 'detail-token-for-tests';

function get(headers: Record<string, string> = {}, method = 'GET'): Request {
  return new Request('https://product.test/api/status', { method, headers });
}

function healthy(): Check[] {
  return [defineCheck('db', () => 'ok'), defineCheck('cache', () => 'degraded', { critical: false })];
}

describe('createStatusHandler', () => {
  it('returns exactly three keys to an anonymous caller', async () => {
    const handler = createStatusHandler({ checks: healthy(), detailToken: TOKEN });
    const response = await handler(get());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(['checkedAt', 'schemaVersion', 'status']);
    expect(body).toMatchObject({ status: 'degraded', schemaVersion: 1 });
  });

  it('returns per-check reports with the detail token', async () => {
    const handler = createStatusHandler({ checks: healthy(), detailToken: () => TOKEN });
    const response = await handler(get({ authorization: `Bearer ${TOKEN}` }));
    const body = await response.json();
    expect(body.status).toBe('degraded');
    expect(body.checks.map((c: { name: string; status: string }) => [c.name, c.status])).toEqual([
      ['db', 'ok'],
      ['cache', 'degraded'],
    ]);
  });

  it('answers 401 to a wrong token or when no token is configured', async () => {
    const withToken = createStatusHandler({ checks: healthy(), detailToken: TOKEN });
    expect((await withToken(get({ authorization: 'Bearer nope' }))).status).toBe(401);
    expect((await withToken(get({ authorization: 'Basic abc' }))).status).toBe(401);
    const withoutToken = createStatusHandler({ checks: healthy() });
    const response = await withoutToken(get({ authorization: `Bearer ${TOKEN}` }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });

  it('answers 503 on a major outage with the same body shape', async () => {
    const handler = createStatusHandler({
      checks: [
        defineCheck('db', () => {
          throw new Error('down');
        }),
      ],
    });
    const response = await handler(get());
    expect(response.status).toBe(503);
    expect(Object.keys(await response.json()).sort()).toEqual(['checkedAt', 'schemaVersion', 'status']);
  });

  it('rejects other methods and sends no body on HEAD', async () => {
    const handler = createStatusHandler({ checks: healthy() });
    const post = await handler(get({}, 'POST'));
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    const head = await handler(get({}, 'HEAD'));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('reuses results within cacheMs and shares one run between concurrent requests', async () => {
    let now = 1_000_000;
    const run = vi.fn(async () => 'ok' as const);
    const handler = createStatusHandler({ checks: [defineCheck('db', run)], cacheMs: 10_000, clock: () => now });
    await Promise.all([handler(get()), handler(get()), handler(get())]);
    expect(run).toHaveBeenCalledTimes(1);
    now += 5_000;
    await handler(get());
    expect(run).toHaveBeenCalledTimes(1);
    now += 10_000;
    await handler(get());
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('rejects duplicate check names at setup', () => {
    expect(() =>
      createStatusHandler({ checks: [defineCheck('db', () => 'ok'), defineCheck('db', () => 'ok')] })
    ).toThrow(/duplicate/);
  });

  it('produces bodies the hub parser accepts in both tiers', async () => {
    const handler = createStatusHandler({ checks: healthy(), detailToken: TOKEN });
    const anonymous = parseStatusResponse(await (await handler(get())).json());
    const detailed = parseStatusResponse(await (await handler(get({ authorization: `Bearer ${TOKEN}` }))).json());
    expect(anonymous.ok && anonymous.status.tier).toBe('anonymous');
    expect(detailed.ok && detailed.status.tier).toBe('detailed');
  });
});
