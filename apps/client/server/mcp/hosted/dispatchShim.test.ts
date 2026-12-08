import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDispatchRequest, buildDispatchResponse } from './dispatchShim';

const outer = {
  headers: {
    authorization: 'Bearer b4m_live_test',
    'x-api-key': 'b4m_live_other',
    cookie: 'session=abc',
    host: 'app.example.com',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.9',
    'cloudfront-viewer-address': '198.51.100.7:4433',
    'cloudfront-viewer-country': 'NZ',
    'mcp-session-id': 'sess',
  },
  socket: { remoteAddress: '10.0.0.5' },
};

const UA = 'b4m-mcp/claude-code';

afterEach(() => vi.unstubAllEnvs());

describe('buildDispatchRequest', () => {
  it('builds the URL and query Next would, with path params merged over the query string', () => {
    const req = buildDispatchRequest(
      outer,
      {
        method: 'GET',
        path: '/api/v1/published-pages/{public_id}/files/download',
        params: { public_id: 'p_1' },
        query: { path: 'a b/c.html', public_id: 'spoof', skip: undefined },
      },
      UA
    );
    expect(req.method).toBe('GET');
    expect(req.url).toBe('/api/v1/published-pages/p_1/files/download?path=a+b%2Fc.html&public_id=spoof');
    expect(req.query).toEqual({ path: 'a b/c.html', public_id: 'p_1' });
    expect(req.cookies).toEqual({});
    expect(req.socket.remoteAddress).toBe('10.0.0.5');
  });

  it('merges only the params the route template names, so an extra key cannot shadow the query', () => {
    const req = buildDispatchRequest(
      outer,
      {
        method: 'GET',
        path: '/api/v1/published-pages/{public_id}/files/download',
        params: { public_id: 'p_1', path: 'spoof.html' },
        query: { path: 'index.html' },
      },
      UA
    );
    expect(req.query).toEqual({ path: 'index.html', public_id: 'p_1' });
  });

  it('encodes a param value into one segment and refuses one that could leave it', () => {
    const req = buildDispatchRequest(
      outer,
      { method: 'GET', path: '/api/v1/published-pages/{public_id}', params: { public_id: 'a?b#c' } },
      UA
    );
    expect(req.url).toBe('/api/v1/published-pages/a%3Fb%23c');
    expect(req.query).toEqual({ public_id: 'a?b#c' });

    for (const value of ['', '.', '..', 'a/b', 'a%2Fb', 'a\\b', '%2e%2e']) {
      expect(
        () =>
          buildDispatchRequest(
            outer,
            { method: 'GET', path: '/api/v1/published-pages/{public_id}', params: { public_id: value } },
            UA
          ),
        value
      ).toThrow(/Invalid path parameter/);
    }
  });

  it('carries only the allowlisted headers, sets the MCP user agent and describes the body', async () => {
    const body = { title: 'caf\u00e9' };
    const req = buildDispatchRequest(
      outer,
      { method: 'POST', path: '/api/v1/artifacts/{id}/publish', params: { id: 'x' }, body },
      UA
    );
    expect(req.headers).toEqual({
      authorization: 'Bearer b4m_live_test',
      host: 'app.example.com',
      'x-forwarded-proto': 'https',
      'cloudfront-viewer-address': '198.51.100.7:4433',
      'cloudfront-viewer-country': 'NZ',
      'user-agent': UA,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(JSON.stringify(body))),
    });
    expect(req.body).toEqual(body);
    expect(req.body).not.toBe(body);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    expect(raw).toBe(JSON.stringify(body));
  });

  it('forwards x-forwarded-for only on self-host', () => {
    const target = { method: 'GET', path: '/api/v1/me' };
    expect(buildDispatchRequest(outer, target, UA).headers['x-forwarded-for']).toBeUndefined();
    vi.stubEnv('B4M_SELF_HOST', 'true');
    expect(buildDispatchRequest(outer, target, UA).headers['x-forwarded-for']).toBe('203.0.113.9');
  });
});

describe('buildDispatchResponse', () => {
  const req = () => buildDispatchRequest(outer, { method: 'GET', path: '/api/v1/me' }, UA);

  it('resolves on finish with what res.status().json() wrote', async () => {
    const { res, done } = buildDispatchResponse(req());
    res.setHeader('x-a', ['1', '2']);
    res.status(201).json({ ok: true });
    await expect(done).resolves.toEqual({
      status: 201,
      headers: expect.objectContaining({
        'content-type': 'application/json; charset=utf-8',
        'content-length': '11',
        'x-a': '1, 2',
      }),
      bytes: Buffer.from('{"ok":true}'),
    });
  });

  it('records chunks from write and end once each', async () => {
    const { res, done } = buildDispatchResponse(req());
    res.write('ab');
    res.write(Buffer.from('cd'));
    res.end('ef', 'utf8');
    expect(Buffer.from((await done).bytes).toString()).toBe('abcdef');
  });

  it('sends a redirect and an empty 204 as Next does', async () => {
    const a = buildDispatchResponse(req());
    a.res.redirect(303, 'https://files.example.com/x');
    expect(await a.done).toMatchObject({ status: 303, headers: { location: 'https://files.example.com/x' } });

    const b = buildDispatchResponse(req());
    b.res.status(204).send({ ignored: true });
    expect((await b.done).bytes).toHaveLength(0);
  });

  it('rejects on close without finish and emits close for the timing hook', async () => {
    const { res, done } = buildDispatchResponse(req());
    const closed = vi.fn();
    res.on('close', closed);
    res.write('partial');
    res.destroy();
    await expect(done).rejects.toThrow(/closed before it finished/);
    expect(closed).toHaveBeenCalled();
  });
});
