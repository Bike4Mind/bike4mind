import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const base = vi.hoisted(() => ({ url: '' }));
vi.mock('@server/utils/chatCompletionBaseUrl', () => ({ chatCompletionBaseUrl: () => base.url }));

import handler from '../turns-proxy';

const listen = (server: http.Server) =>
  new Promise<string>(resolve =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  );

describe('POST /api/turns-proxy (served as /api/v1/turns)', () => {
  let upstream: http.Server;
  let proxy: http.Server;
  let proxyUrl: string;
  let seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string };

  beforeEach(async () => {
    seen = { headers: {}, body: '' };
    upstream = http.createServer((req, res) => {
      seen.method = req.method;
      seen.url = req.url;
      seen.headers = req.headers;
      req.on('data', chunk => (seen.body += chunk));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'req-1' });
        res.write('data: {"type":"turn","quest_id":"q1","session_id":"s1"}\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    base.url = await listen(upstream);

    proxy = http.createServer((req, res) => {
      const r = res as unknown as NextApiResponse;
      r.status = (code: number) => {
        res.statusCode = code;
        return r;
      };
      r.json = (body: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      };
      void handler(req as NextApiRequest, r);
    });
    proxyUrl = await listen(proxy);
  });

  afterEach(async () => {
    await Promise.all([upstream, proxy].map(s => new Promise(resolve => s.close(resolve))));
  });

  it('forwards the body and auth headers to the turns path and streams the SSE back', async () => {
    const response = await fetch(`${proxyUrl}/api/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer abc', 'X-Client-Name': 'b4m-web' },
      body: JSON.stringify({ session_id: 's1', message: 'hi' }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('cache-control')).toContain('no-transform');
    expect(response.headers.get('x-request-id')).toBe('req-1');
    expect(await response.text()).toContain('"type":"turn"');
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/api/v1/turns');
    expect(seen.headers.authorization).toBe('Bearer abc');
    expect(seen.headers['x-client-name']).toBe('b4m-web');
    expect(JSON.parse(seen.body)).toEqual({ session_id: 's1', message: 'hi' });
  });

  it('appends this hop to the forwarded-for chain instead of replacing it', async () => {
    await fetch(`${proxyUrl}/api/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
      body: '{}',
    });

    expect(seen.headers['x-forwarded-for']).toMatch(/^203\.0\.113\.9, /);
  });

  it('forwards an API key sent as x-api-key', async () => {
    await fetch(`${proxyUrl}/api/v1/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'b4m_key' },
      body: '{}',
    });

    expect(seen.headers['x-api-key']).toBe('b4m_key');
  });

  it('refuses other methods', async () => {
    const response = await fetch(`${proxyUrl}/api/v1/turns`);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('passes an upstream error status and body through unchanged', async () => {
    await new Promise(resolve => upstream.close(resolve));
    upstream = http.createServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Retry-After': '7' });
      res.end('{"error":"nope"}');
    });
    base.url = await listen(upstream);

    const response = await fetch(`${proxyUrl}/api/v1/turns`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(403);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(await response.json()).toEqual({ error: 'nope' });
  });

  it('answers 502 when the turns service is unreachable', async () => {
    await new Promise(resolve => upstream.close(resolve));
    const response = await fetch(`${proxyUrl}/api/v1/turns`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(502);
  });
});
