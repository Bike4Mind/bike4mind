import { createHash } from 'node:crypto';
import { createMocks } from 'node-mocks-http';
import type { NextApiRequest, NextApiResponse } from 'next';
import { describe, expect, it } from 'vitest';
import handler from '../org-artifact-sandbox';

function request(method: 'GET' | 'HEAD' | 'POST') {
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({ method });
  handler(req, res);
  return { status: res._getStatusCode(), body: String(res._getData()), header: (name: string) => res.getHeader(name) };
}

describe('GET /api/org-artifact-sandbox', () => {
  it('allows exactly one script, the one it serves', () => {
    const { status, body, header } = request('GET');
    const scripts = [...body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    const hash = createHash('sha256').update(scripts[0]).digest('base64');

    expect(status).toBe(200);
    expect(scripts).toHaveLength(1);
    expect(String(header('Content-Security-Policy'))).toContain(`script-src 'sha256-${hash}';`);
  });

  it('allows no network source and only the scripts flag', () => {
    expect(String(request('GET').header('Content-Security-Policy')).replace(/'sha256-[^']+'/, 'HASH')).toBe(
      "default-src 'none'; script-src HASH; style-src 'unsafe-inline'; img-src data:; font-src data:; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts"
    );
    expect(request('GET').header('Connection-Allowlist')).toBe('()');
  });

  it('answers HEAD without a body and refuses other methods', () => {
    expect(request('HEAD')).toMatchObject({ status: 200, body: '' });
    expect(request('POST').status).toBe(405);
  });
});
