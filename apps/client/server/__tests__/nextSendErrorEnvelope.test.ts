import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';

// Next parses API bodies before our handlers run and answers parse errors itself. The pnpm patch
// in patches/next@*.patch makes those answers the shared JSON error envelope; these tests fail if
// a Next bump drops it.
describe('Next pages-API body-parse errors', () => {
  const handler = vi.fn((req: { body: unknown }, res: { json: (body: unknown) => void }) => {
    res.json({ got: req.body });
  });
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      void apiResolver(
        req,
        res,
        {},
        { default: handler },
        { previewModeId: '', previewModeEncryptionKey: '', previewModeSigningKey: '' },
        false
      );
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  const post = (body: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  it('answers a malformed JSON body with the JSON error envelope', async () => {
    handler.mockClear();
    const res = await post('{bad');

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers an oversize body with the JSON error envelope', async () => {
    const res = await post(JSON.stringify({ pad: 'x'.repeat(1024 * 1024) }));

    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect((await res.json()).error).toMatch(/limit/);
  });

  it('still passes a valid JSON body to the handler', async () => {
    const res = await post('{"a":1}');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ got: { a: 1 } });
  });

  // Production loads these pre-built copies (module.compiled.js), not api-resolver.js above.
  it.each(['pages-api.runtime.prod.js', 'pages-api-turbo.runtime.prod.js'])('patches the compiled %s', file => {
    const nextDir = path.dirname(require.resolve('next/package.json'));
    const source = readFileSync(path.join(nextDir, 'dist/compiled/next-server', file), 'utf8');

    expect(source).toContain('e.end(JSON.stringify({error:r}))');
    expect(source).not.toContain('statusMessage=r,e.end(r)');
  });
});
