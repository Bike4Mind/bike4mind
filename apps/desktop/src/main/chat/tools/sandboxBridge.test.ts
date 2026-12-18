import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startProxyBridge, type ProxyBridge } from './sandboxBridge';

let bridge: ProxyBridge | undefined;
let upstream: net.Server | undefined;

afterEach(async () => {
  await bridge?.close();
  await new Promise<void>(resolve => (upstream ? upstream.close(() => resolve()) : resolve()));
  bridge = undefined;
  upstream = undefined;
});

async function echoServer(): Promise<number> {
  upstream = net.createServer(socket => {
    socket.on('data', chunk => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>(resolve => upstream?.listen(0, '127.0.0.1', () => resolve()));
  return (upstream.address() as net.AddressInfo).port;
}

function exchange(socketPath: string, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.connect(socketPath);
    let out = '';
    client.on('data', chunk => {
      out += chunk.toString();
      client.end();
    });
    client.on('close', () => resolve(out));
    client.on('error', reject);
    client.write(message);
  });
}

describe('startProxyBridge', () => {
  it('hands each connection on its socket to the proxy port and back', async () => {
    const port = await echoServer();
    bridge = await startProxyBridge(port);

    expect(await exchange(bridge.socketPath, 'one')).toBe('echo:one');
    expect(await exchange(bridge.socketPath, 'two')).toBe('echo:two');
  });

  it('serves several connections at once', async () => {
    const port = await echoServer();
    bridge = await startProxyBridge(port);

    const answers = await Promise.all(['a', 'b', 'c'].map(message => exchange(bridge?.socketPath ?? '', message)));

    expect(answers).toEqual(['echo:a', 'echo:b', 'echo:c']);
  });

  it('keeps the socket private to this user', async () => {
    bridge = await startProxyBridge(await echoServer());

    expect(statSync(bridge.socketPath).mode & 0o077).toBe(0);
  });

  it('closes a connection whose proxy is gone, without taking the bridge down', async () => {
    const port = await echoServer();
    bridge = await startProxyBridge(port);
    await new Promise<void>(resolve => upstream?.close(() => resolve()));
    upstream = undefined;

    expect(await exchange(bridge.socketPath, 'lost')).toBe('');
    // A later connection is still accepted.
    expect(await exchange(bridge.socketPath, 'again')).toBe('');
  });

  it('removes its socket and folder on close', async () => {
    bridge = await startProxyBridge(await echoServer());
    const { socketPath } = bridge;

    await bridge.close();

    expect(existsSync(socketPath)).toBe(false);
    bridge = undefined;
  });

  it('puts the socket in /tmp when the temp folder is too long for a socket path', async () => {
    const deep = await mkdtemp(join(tmpdir(), 'b4m-bridge-long-'));
    const long = join(deep, 'a'.repeat(60), 'b'.repeat(30));
    await mkdir(long, { recursive: true });
    vi.stubEnv('TMPDIR', long);
    try {
      bridge = await startProxyBridge(await echoServer());

      expect(bridge.socketPath.startsWith('/tmp/b4m-proxy-')).toBe(true);
      expect(await exchange(bridge.socketPath, 'ok')).toBe('echo:ok');
    } finally {
      vi.unstubAllEnvs();
      await rm(deep, { recursive: true, force: true });
    }
  });

  it('cuts a live connection when it closes', async () => {
    bridge = await startProxyBridge(await echoServer());
    const client = net.connect(bridge.socketPath);
    await new Promise<void>(resolve => client.once('connect', () => resolve()));
    const closed = new Promise<void>(resolve => client.once('close', () => resolve()));

    await bridge.close();
    bridge = undefined;

    await closed;
    expect(client.destroyed).toBe(true);
  });

  it("removes the folder of a bridge whose process is gone, and leaves a running process's alone", async () => {
    // The folder bridges use: the temp folder, or /tmp when that is too long for a socket path.
    const parent = Buffer.byteLength(tmpdir()) <= 60 ? tmpdir() : '/tmp';
    const stale = await mkdtemp(join(parent, 'b4m-proxy-2147483646-'));
    const live = await mkdtemp(join(parent, `b4m-proxy-${process.pid}-`));
    try {
      bridge = await startProxyBridge(await echoServer());

      expect(existsSync(stale)).toBe(false);
      expect(existsSync(live)).toBe(true);
    } finally {
      await rm(live, { recursive: true, force: true });
      await rm(stale, { recursive: true, force: true });
    }
  });
});
