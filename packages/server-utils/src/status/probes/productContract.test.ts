import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStatusHandler, type CheckStatus } from '@bike4mind/status-kit';
import type { ProductFetch } from '../productProbes';
import { checkProductContract, pinnedProductFetch, PRODUCT_BODY_MAX_BYTES } from './productContract';

const TOKEN = 'detail-token-value';
const SECRET_MESSAGE = 'db password rejected for host internal-db';
const egress = (checkUrl = 'https://status.acme.example/status', allowedHosts = ['acme.example']) => ({
  egress: { checkUrl, allowedHosts },
});

const states: Record<string, CheckStatus> = {};
const handler = createStatusHandler({
  cacheMs: 0,
  detailToken: TOKEN,
  checks: [
    { name: 'queue', critical: false, timeoutMs: 1000, run: () => states.queue ?? 'ok' },
    {
      name: 'database',
      critical: true,
      timeoutMs: 1000,
      run: () => ({ status: states.database ?? 'ok', message: SECRET_MESSAGE }),
    },
  ],
});
const handlerFetch: ProductFetch = (url, init) => handler(new Request(url, init));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const BODY = { status: 'operational', checkedAt: '2026-12-01T10:00:00Z', schemaVersion: 1 };

const check = (fetch: ProductFetch, token: string | null = null, product = egress()) =>
  checkProductContract(product, { fetch, token, signal: new AbortController().signal, nowMs: () => 0 });

describe('checkProductContract against a status-kit handler', () => {
  it('reads the anonymous tier as the overall state, with no checks', async () => {
    states.database = 'ok';
    expect(await check(handlerFetch)).toEqual({ outcome: 'ok', latencyMs: 0, statusCode: 200 });
  });

  it('reads the detailed tier with a token, keeps only check names and states, and maps a critical down to major', async () => {
    states.database = 'down';
    states.queue = 'degraded';
    const result = await check(handlerFetch, TOKEN);
    expect(result).toMatchObject({ outcome: 'fail', failImpact: 'major', statusCode: 503 });
    expect(result.checks).toEqual([
      { name: 'database', state: 'major_outage' },
      { name: 'queue', state: 'degraded' },
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET_MESSAGE);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    delete states.database;
    delete states.queue;
  });

  it('treats a rejected token as unknown, and a 401 without one as a failure', async () => {
    expect(await check(handlerFetch, 'wrong')).toMatchObject({ unknown: true, errorClass: 'token_rejected' });
    const unauthorized: ProductFetch = async () => new Response(null, { status: 401 });
    expect(await check(unauthorized)).toMatchObject({ outcome: 'fail', errorClass: 'http_401' });
  });
});

describe('checkProductContract reply handling', () => {
  it.each([
    ['a partial outage', json({ ...BODY, status: 'partial_outage' }), { outcome: 'fail', failImpact: 'partial' }],
    ['a degraded product', json({ ...BODY, status: 'degraded' }), { outcome: 'degraded' }],
    ['a 503 major outage', json({ ...BODY, status: 'major_outage' }, 503), { outcome: 'fail', failImpact: 'major' }],
    ['a 503 without major_outage', json(BODY, 503), { unknown: true, errorClass: 'schema_mismatch' }],
    ['schema version 2', json({ ...BODY, schemaVersion: 2 }), { unknown: true, errorClass: 'schema_mismatch' }],
    ['malformed JSON', new Response('{"status":'), { unknown: true, errorClass: 'schema_mismatch' }],
    ['checks that are not an array', json({ ...BODY, checks: {} }), { unknown: true, errorClass: 'schema_mismatch' }],
    ['an empty checks list', json({ ...BODY, checks: [] }), { outcome: 'ok', checks: [] }],
    ['a 500', new Response('x', { status: 500 }), { outcome: 'fail', errorClass: 'http_500' }],
    [
      'a 503 HTML error page',
      new Response('<html>down</html>', { status: 503 }),
      { outcome: 'fail', errorClass: 'http_503' },
    ],
    ['a 503 that is not a status-kit reply', json({ error: 'down' }, 503), { outcome: 'fail', errorClass: 'http_503' }],
    [
      'an oversized body',
      new Response('x'.repeat(PRODUCT_BODY_MAX_BYTES + 1)),
      { unknown: true, errorClass: 'schema_mismatch', errorDetail: 'body over the size cap' },
    ],
  ])('reads %s', async (_name, response, expected) => {
    expect(await check(async () => response)).toMatchObject(expected);
  });

  it('refuses an anonymous reply to a detail token', async () => {
    expect(await check(async () => json(BODY), TOKEN)).toMatchObject({ unknown: true, errorClass: 'schema_mismatch' });
  });

  it('fails a redirect without following it', async () => {
    const fetch = vi.fn<ProductFetch>(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })
    );
    expect(await check(fetch)).toMatchObject({ outcome: 'fail', errorClass: 'http_3xx', statusCode: 302 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'manual' });
  });

  it('never fetches a host outside allowedHosts or a non-https URL', async () => {
    const fetch = vi.fn<ProductFetch>();
    expect(await check(fetch, null, egress('https://other.example/status'))).toMatchObject({
      unknown: true,
      errorClass: 'host_not_allowed',
    });
    expect(await check(fetch, null, egress('http://status.acme.example/status'))).toMatchObject({
      errorClass: 'host_not_allowed',
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('pinnedProductFetch', () => {
  let server: Server;
  let connections = 0;
  let port = 0;
  beforeAll(async () => {
    server = createServer((_req, res) => res.end(JSON.stringify(BODY)));
    server.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  it.each(['127.0.0.1', '10.0.0.1'])(
    'marks a private address (%s) unknown without opening a connection',
    async host => {
      const result = await check(pinnedProductFetch, null, egress(`https://${host}:${port}/status`, [host]));
      expect(result).toMatchObject({ outcome: 'skipped', unknown: true, errorClass: 'blocked_address' });
      expect(connections).toBe(0);
    }
  );
});
