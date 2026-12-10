import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SANDBOX_NETWORK_LOG_FILE,
  findAllowedHost,
  isPrivateAddress,
  startSandboxProxy,
  type AllowedHost,
  type SandboxNetworkLogEntry,
  type SandboxProxy,
} from './sandboxProxy';

const IDENTITY = { sessionId: 'session-1', callId: 'call-1', project: '/work/project' };

type Origin = { port: number; received: http.IncomingHttpHeaders[]; urls: string[]; close: () => Promise<void> };

async function startOrigin(): Promise<Origin> {
  const received: http.IncomingHttpHeaders[] = [];
  const urls: string[] = [];
  const server = http.createServer((request, response) => {
    received.push(request.headers);
    urls.push(request.url ?? '');
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('origin-says-hello');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    urls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function startEchoServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function basicAuth(proxyUrl: string): string {
  const { username } = new URL(proxyUrl);
  return `Basic ${Buffer.from(`${username}:x`).toString('base64')}`;
}

/** Opens a CONNECT and resolves with the status line and the still-open socket. */
function connectThroughProxy(
  proxyPort: number,
  authority: string,
  authorization?: string
): Promise<{ status: string; body: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (authorization) lines.push(`Proxy-Authorization: ${authorization}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buffered = '';
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString('utf8');
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onData);
      resolve({ status: buffered.split('\r\n')[0] ?? '', body: buffered.slice(end + 4), socket });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

function requestThroughProxy(
  proxyPort: number,
  options: { url: string; method?: string; authorization?: string; headers?: http.OutgoingHttpHeaders }
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: options.method ?? 'GET',
        path: options.url,
        headers: {
          ...(options.authorization ? { 'Proxy-Authorization': options.authorization } : {}),
          ...options.headers,
        },
        agent: false,
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      }
    );
    request.on('error', reject);
    request.end();
  });
}

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

describe('sandboxProxy', () => {
  let dataDirectory: string;
  let origin: Origin;
  let echo: { port: number; close: () => Promise<void> };
  let proxy: SandboxProxy;
  let allowlist: AllowedHost[];
  let clock: number;
  let resolved: Record<string, string[]>;
  let dialPort: number;

  const start = async (overrides: Partial<Parameters<typeof startSandboxProxy>[0]> = {}): Promise<void> => {
    proxy = await startSandboxProxy({
      getAllowlist: () => allowlist,
      dataDirectory,
      now: () => clock,
      resolveHost: async host => resolved[host] ?? [],
      redirectDial: address => ({ address, port: dialPort }),
      ...overrides,
    });
  };

  const readLog = async (expectedCount: number): Promise<SandboxNetworkLogEntry[]> =>
    waitFor(async () => {
      const text = await readFile(join(dataDirectory, SANDBOX_NETWORK_LOG_FILE), 'utf8').catch(() => '');
      const entries = text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as SandboxNetworkLogEntry);
      return entries.length >= expectedCount ? entries : undefined;
    });

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'sandbox-proxy-'));
    origin = await startOrigin();
    echo = await startEchoServer();
    dialPort = origin.port;
    clock = 1_000;
    allowlist = [{ host: 'allowed.test', allowPlainHttp: true }, { host: '*.wild.test' }];
    resolved = {
      'allowed.test': ['127.0.0.1'],
      'api.wild.test': ['203.0.113.5'],
      'rebind.wild.test': ['10.0.0.7'],
    };
  });

  afterEach(async () => {
    await proxy?.close();
    await origin.close();
    await echo.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  describe('listening', () => {
    it('listens on loopback on a port the OS assigned, never 22 or 5900', async () => {
      await start();
      expect(proxy.port).toBeGreaterThan(0);
      expect([22, 5900]).not.toContain(proxy.port);
      const reachable = await new Promise<boolean>(resolve => {
        const socket = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
          socket.destroy();
          resolve(true);
        });
        socket.on('error', () => resolve(false));
      });
      expect(reachable).toBe(true);
    });

    it('hands out a proxy URL with a per-call credential', async () => {
      await start();
      const first = new URL(proxy.registerCall(IDENTITY));
      const second = new URL(proxy.registerCall({ ...IDENTITY, callId: 'call-2' }));
      expect(first.hostname).toBe('127.0.0.1');
      expect(first.port).toBe(String(proxy.port));
      expect(first.username).toMatch(/^call-/);
      expect(first.username).not.toBe(second.username);
    });
  });

  describe('credentials', () => {
    it('answers 407 to a request with no credential', async () => {
      await start();
      const result = await requestThroughProxy(proxy.port, { url: 'http://allowed.test/' });
      expect(result.status).toBe(407);
      expect(origin.urls).toEqual([]);
    });

    it('answers 407 to an unknown credential and to a revoked one', async () => {
      await start();
      const url = proxy.registerCall(IDENTITY);
      const forged = `Basic ${Buffer.from('call-forged:x').toString('base64')}`;
      expect(
        (await requestThroughProxy(proxy.port, { url: 'http://allowed.test/', authorization: forged })).status
      ).toBe(407);
      proxy.revokeCall(IDENTITY.callId);
      const revoked = await requestThroughProxy(proxy.port, {
        url: 'http://allowed.test/',
        authorization: basicAuth(url),
      });
      expect(revoked.status).toBe(407);
    });

    it('answers a CONNECT with no credential 407 and opens nothing', async () => {
      await start();
      const result = await connectThroughProxy(proxy.port, 'allowed.test:443');
      expect(result.status).toContain('407');
      result.socket.destroy();
    });
  });

  describe('plain HTTP', () => {
    it('forwards a listed host and strips Proxy-Authorization', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await requestThroughProxy(proxy.port, {
        url: 'http://allowed.test/path?q=1',
        authorization,
        headers: { 'X-Test': 'kept' },
      });
      expect(result).toEqual({ status: 200, body: 'origin-says-hello' });
      expect(origin.urls).toEqual(['/path?q=1']);
      expect(origin.received[0]?.['proxy-authorization']).toBeUndefined();
      expect(origin.received[0]?.['x-test']).toBe('kept');
      expect(origin.received[0]?.host).toBe('allowed.test');
    });

    it('refuses plain HTTP to a host listed for HTTPS only', async () => {
      resolved['api.wild.test'] = ['127.0.0.1'];
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await requestThroughProxy(proxy.port, { url: 'http://api.wild.test/', authorization });
      expect(result.status).toBe(403);
      expect(origin.urls).toEqual([]);
    });

    it('logs the method and never the path or headers', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      await requestThroughProxy(proxy.port, {
        url: 'http://allowed.test/secret/path?token=abc',
        method: 'POST',
        authorization,
      });
      const [entry] = await readLog(1);
      const raw = await readFile(join(dataDirectory, SANDBOX_NETWORK_LOG_FILE), 'utf8');
      expect(entry).toMatchObject({
        kind: 'http',
        method: 'POST',
        host: 'allowed.test',
        port: 80,
        decision: 'allowed',
      });
      expect(raw).not.toContain('secret');
      expect(raw).not.toContain('token');
    });
  });

  describe('host refusal', () => {
    it('answers 403 with a one-line body naming the host, for CONNECT and HTTP', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const connect = await connectThroughProxy(proxy.port, 'evil.test:443', authorization);
      expect(connect.status).toContain('403');
      expect(connect.body).toContain('evil.test');
      expect(connect.body.trim().split('\n')).toHaveLength(1);
      connect.socket.destroy();

      const plain = await requestThroughProxy(proxy.port, { url: 'http://evil.test/x', authorization });
      expect(plain.status).toBe(403);
      expect(plain.body).toContain('evil.test');
      expect(plain.body.trim().split('\n')).toHaveLength(1);
    });

    it('refuses a listed host on an unlisted port', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await connectThroughProxy(proxy.port, 'allowed.test:8443', authorization);
      expect(result.status).toContain('403');
      result.socket.destroy();
      const [entry] = await readLog(1);
      expect(entry?.decision).toBe('refused-port');
    });

    it('matches *. suffixes but not the bare suffix domain or a lookalike', () => {
      const list: AllowedHost[] = [{ host: '*.wild.test' }];
      expect(findAllowedHost(list, 'api.wild.test')).toBeDefined();
      expect(findAllowedHost(list, 'a.b.wild.test')).toBeDefined();
      expect(findAllowedHost(list, 'wild.test')).toBeUndefined();
      expect(findAllowedHost(list, 'evilwild.test')).toBeUndefined();
      expect(findAllowedHost(list, 'wild.test.evil.test')).toBeUndefined();
    });

    it('reads the allowlist on every request', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      allowlist = [];
      const result = await requestThroughProxy(proxy.port, { url: 'http://allowed.test/', authorization });
      expect(result.status).toBe(403);
    });
  });

  describe('address ranges', () => {
    it('refuses a listed wildcard name that resolves to a private address', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await connectThroughProxy(proxy.port, 'rebind.wild.test:443', authorization);
      expect(result.status).toContain('403');
      result.socket.destroy();
      const [entry] = await readLog(1);
      expect(entry?.decision).toBe('refused-address');
    });

    it('allows a private address when that exact host is listed', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await requestThroughProxy(proxy.port, { url: 'http://allowed.test/', authorization });
      expect(result.status).toBe(200);
    });

    it('refuses an IP literal unless listed', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const refused = await connectThroughProxy(proxy.port, '127.0.0.1:443', authorization);
      expect(refused.status).toContain('403');
      refused.socket.destroy();

      allowlist = [{ host: '127.0.0.1' }];
      const listed = await connectThroughProxy(proxy.port, '127.0.0.1:443', authorization);
      expect(listed.status).toContain('200');
      listed.socket.destroy();
    });

    it('classifies loopback, link-local, private and public addresses', () => {
      for (const address of [
        '127.0.0.1',
        '10.1.2.3',
        '172.16.0.1',
        '192.168.1.1',
        '169.254.169.254',
        '::1',
        'fe80::1',
        'fd00::1',
        '::ffff:10.0.0.1',
      ]) {
        expect(isPrivateAddress(address), address).toBe(true);
      }
      for (const address of ['93.184.216.34', '203.0.113.5', '2606:4700::1111', '172.32.0.1']) {
        expect(isPrivateAddress(address), address).toBe(false);
      }
    });

    it('refuses a name that does not resolve', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      allowlist = [{ host: 'ghost.test' }];
      const result = await connectThroughProxy(proxy.port, 'ghost.test:443', authorization);
      expect(result.status).toContain('403');
      result.socket.destroy();
    });
  });

  describe('CONNECT tunnel', () => {
    it('copies bytes both ways without touching them and logs the totals', async () => {
      dialPort = echo.port;
      resolved['api.wild.test'] = ['127.0.0.1'];
      // The wildcard entry refuses loopback, so list this host exactly for the byte-copy case.
      allowlist = [{ host: 'api.wild.test' }];
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const { status, socket } = await connectThroughProxy(proxy.port, 'api.wild.test:443', authorization);
      expect(status).toContain('200');

      const reply = await new Promise<string>(resolve => {
        socket.once('data', chunk => resolve(chunk.toString()));
        socket.write('\x16\x03\x01binary-hello');
      });
      expect(reply).toBe('echo:\x16\x03\x01binary-hello');
      clock = 1_750;
      socket.end();

      const [entry] = await readLog(1);
      expect(entry).toMatchObject({
        sessionId: 'session-1',
        callId: 'call-1',
        project: '/work/project',
        host: 'api.wild.test',
        port: 443,
        kind: 'connect',
        decision: 'allowed',
        bytesToServer: '\x16\x03\x01binary-hello'.length,
        bytesFromServer: reply.length,
        durationMs: 750,
        ts: new Date(1_000).toISOString(),
      });
      expect(entry).not.toHaveProperty('method');
    });

    it('closes a tunnel that goes idle and logs it', async () => {
      dialPort = echo.port;
      allowlist = [{ host: 'allowed.test' }];
      await start({ idleTimeoutMs: 100 });
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const { socket } = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      await closed;
      const [entry] = await readLog(1);
      expect(entry).toMatchObject({ kind: 'connect', decision: 'allowed' });
    });

    it('caps concurrent tunnels per call and frees a slot when one closes', async () => {
      dialPort = echo.port;
      allowlist = [{ host: 'allowed.test' }];
      await start({ maxTunnelsPerCall: 2 });
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const other = basicAuth(proxy.registerCall({ ...IDENTITY, callId: 'call-2' }));

      const first = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
      const second = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
      const third = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
      expect([first.status, second.status].every(status => status.includes('200'))).toBe(true);
      expect(third.status).toContain('429');
      third.socket.destroy();

      const otherCall = await connectThroughProxy(proxy.port, 'allowed.test:443', other);
      expect(otherCall.status).toContain('200');

      const freed = new Promise<void>(resolve => first.socket.once('close', () => resolve()));
      first.socket.destroy();
      await freed;
      const retry = await waitFor(async () => {
        const attempt = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
        if (attempt.status.includes('200')) return attempt;
        attempt.socket.destroy();
        return undefined;
      });
      for (const { socket } of [second, otherCall, retry]) socket.destroy();
    });
  });

  describe('hardening', () => {
    it('holds the tunnel cap against a burst of simultaneous CONNECTs', async () => {
      dialPort = echo.port;
      allowlist = [{ host: 'allowed.test' }];
      await start({
        maxTunnelsPerCall: 2,
        resolveHost: async () => {
          await new Promise(resolve => setTimeout(resolve, 50));
          return ['127.0.0.1'];
        },
      });
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const results = await Promise.all(
        Array.from({ length: 6 }, () => connectThroughProxy(proxy.port, 'allowed.test:443', authorization))
      );
      expect(results.filter(result => result.status.includes('200'))).toHaveLength(2);
      expect(results.filter(result => result.status.includes('429'))).toHaveLength(4);
      for (const { socket } of results) socket.destroy();
    });

    it('does not dial when the client leaves during name resolution', async () => {
      dialPort = echo.port;
      allowlist = [{ host: 'allowed.test' }];
      let dialed = false;
      await start({
        resolveHost: async () => {
          await new Promise(resolve => setTimeout(resolve, 100));
          return ['127.0.0.1'];
        },
        redirectDial: address => {
          dialed = true;
          return { address, port: echo.port };
        },
      });
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const socket = net.connect({ host: '127.0.0.1', port: proxy.port });
      socket.write(`CONNECT allowed.test:443 HTTP/1.1\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
      await new Promise(resolve => setTimeout(resolve, 20));
      socket.destroy();
      const [entry] = await readLog(1);
      expect(entry?.decision).toBe('failed');
      expect(dialed).toBe(false);
    });

    it('revokes every credential of a re-registered call id', async () => {
      await start();
      const first = proxy.registerCall(IDENTITY);
      proxy.registerCall(IDENTITY);
      proxy.revokeCall(IDENTITY.callId);
      const result = await requestThroughProxy(proxy.port, {
        url: 'http://allowed.test/',
        authorization: basicAuth(first),
      });
      expect(result.status).toBe(407);
    });

    it('cuts the live tunnels of a revoked call', async () => {
      dialPort = echo.port;
      allowlist = [{ host: 'allowed.test' }];
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const { socket } = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      proxy.revokeCall(IDENTITY.callId);
      await closed;
    });

    it('logs a failed dial as failed, not allowed', async () => {
      allowlist = [{ host: 'allowed.test' }];
      const unused = net.createServer();
      await new Promise<void>(resolve => unused.listen(0, '127.0.0.1', resolve));
      const closedPort = (unused.address() as net.AddressInfo).port;
      await new Promise<void>(resolve => unused.close(() => resolve()));
      dialPort = closedPort;
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await connectThroughProxy(proxy.port, 'allowed.test:443', authorization);
      expect(result.status).toContain('502');
      const [entry] = await readLog(1);
      expect(entry?.decision).toBe('failed');
    });

    it('prefers an exact entry over a wildcard and merges the plain-HTTP opt-in', () => {
      const list: AllowedHost[] = [{ host: '*.foo.test' }, { host: 'a.foo.test', allowPlainHttp: true }];
      expect(findAllowedHost(list, 'a.foo.test')).toEqual({ host: 'a.foo.test', allowPlainHttp: true });
      expect(findAllowedHost([...list].reverse(), 'a.foo.test')).toEqual({ host: 'a.foo.test', allowPlainHttp: true });
    });

    it('classifies hex-mapped, compatible, NAT64, 6to4 and site-local addresses', () => {
      for (const address of [
        '::ffff:7f00:1',
        '::127.0.0.1',
        'fec0::1',
        '64:ff9b::a00:1',
        '2002:7f00:1::',
        '198.18.0.1',
      ]) {
        expect(isPrivateAddress(address), address).toBe(true);
      }
      expect(isPrivateAddress('::ffff:5db8:d822')).toBe(false);
      expect(isPrivateAddress('2002:5db8:d822::')).toBe(false);
    });

    it('re-frames a chunked body instead of sending it raw', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port: proxy.port,
            method: 'GET',
            path: 'http://allowed.test/',
            headers: { 'Proxy-Authorization': authorization, 'Transfer-Encoding': 'chunked' },
            agent: false,
          },
          response => {
            response.resume();
            resolve(response.statusCode ?? 0);
          }
        );
        request.on('error', reject);
        request.write('GET /smuggled HTTP/1.1\r\nHost: allowed.test\r\n\r\n');
        request.end();
      });
      expect(result).toBe(200);
      expect(origin.urls).toEqual(['/']);
      expect(origin.received[0]?.['transfer-encoding']).toBe('chunked');
    });

    it('refuses a CONNECT target with characters a host cannot have', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      const result = await connectThroughProxy(proxy.port, 'u@x.wild.test:443', authorization);
      expect(result.status).toContain('400');
      result.socket.destroy();
    });
  });

  describe('log file', () => {
    it('writes one 0600 record per connection with the refusal reason', async () => {
      await start();
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      await requestThroughProxy(proxy.port, { url: 'http://allowed.test/', authorization });
      const refused = await connectThroughProxy(proxy.port, 'evil.test:443', authorization);
      refused.socket.destroy();
      const entries = await readLog(2);
      expect(entries.map(entry => entry.decision).sort()).toEqual(['allowed', 'refused-host']);
      if (process.platform !== 'win32') {
        const mode = (await stat(join(dataDirectory, SANDBOX_NETWORK_LOG_FILE))).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    });

    it('rotates to a .1 file past the size cap', async () => {
      await start({ logMaxBytes: 300 });
      const authorization = basicAuth(proxy.registerCall(IDENTITY));
      for (let index = 0; index < 4; index++) {
        const refused = await connectThroughProxy(proxy.port, `evil${index}.test:443`, authorization);
        refused.socket.destroy();
        await readLog(1);
      }
      await proxy.close();
      const rotated = await stat(join(dataDirectory, 'sandbox-network-log.1.jsonl'));
      expect(rotated.size).toBeGreaterThan(0);
    });
  });
});
