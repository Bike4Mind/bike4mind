import { describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ platform: 'linux' as NodeJS.Platform, socat: '/usr/bin/socat' as string | null }));
vi.mock('node:os', async importOriginal => ({
  ...(await importOriginal<typeof import('node:os')>()),
  platform: () => host.platform,
}));
vi.mock('./sandboxBubblewrap', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandboxBubblewrap')>()),
  socatPath: () => host.socat,
}));
vi.mock('./sandboxBridge', () => ({ startProxyBridge: vi.fn() }));

import { startProxyBridge, type ProxyBridge } from './sandboxBridge';
import { platformProxyBridge, SandboxNetworkGateway } from './sandboxNetwork';
import type { SandboxProxy } from './sandboxProxy';

const source = { enabled: async () => true, effectiveAllowlist: async () => [{ host: 'allowed.test' }] };

function fakeProxy(port = 41_234): SandboxProxy & { close: ReturnType<typeof vi.fn> } {
  return {
    port,
    registerCall: ({ callId }) => `http://call-${callId}:x@127.0.0.1:${port}`,
    revokeCall: () => undefined,
    close: vi.fn(async () => undefined),
  };
}

function fakeBridge(): ProxyBridge & { close: ReturnType<typeof vi.fn> } {
  return { socketPath: '/tmp/b4m-proxy-test/proxy.sock', close: vi.fn(async () => undefined) };
}

describe('SandboxNetworkGateway bridge', () => {
  it('hands a call the bridge socket and the proxy port it answers on', async () => {
    const bridge = fakeBridge();
    const startBridge = vi.fn(async () => bridge);
    const gateway = new SandboxNetworkGateway(
      source,
      '/data',
      () => undefined,
      async () => fakeProxy(41_234),
      undefined,
      undefined,
      startBridge
    );

    const call = await gateway.open({ sessionId: 's', callId: 'c' });
    await gateway.open({ sessionId: 's', callId: 'd' });

    expect(call?.launch.bridge).toEqual({ socketPath: bridge.socketPath, port: 41_234 });
    expect(startBridge).toHaveBeenCalledTimes(1);
    expect(startBridge).toHaveBeenCalledWith(41_234);
    await gateway.close();
  });

  it('adds no bridge where the sandbox shares the proxy loopback', async () => {
    const gateway = new SandboxNetworkGateway(
      source,
      '/data',
      () => undefined,
      async () => fakeProxy()
    );

    const call = await gateway.open({ sessionId: 's', callId: 'c' });

    expect(call?.launch.bridge).toBeUndefined();
    await gateway.close();
  });

  it('closes the bridge with the proxy', async () => {
    const bridge = fakeBridge();
    const proxy = fakeProxy();
    const gateway = new SandboxNetworkGateway(
      source,
      '/data',
      () => undefined,
      async () => proxy,
      undefined,
      undefined,
      async () => bridge
    );
    await gateway.open({ callId: 'c' });

    await gateway.close();

    expect(bridge.close).toHaveBeenCalledTimes(1);
    expect(proxy.close).toHaveBeenCalledTimes(1);
  });

  it('opens nothing when the bridge cannot start, stops the proxy, and says why', async () => {
    const proxy = fakeProxy();
    const warn = vi.fn();
    const gateway = new SandboxNetworkGateway(
      source,
      '/data',
      warn,
      async () => proxy,
      undefined,
      undefined,
      async () => {
        throw new Error('no socat');
      }
    );

    expect(await gateway.open({ callId: 'c' })).toBeNull();

    expect(proxy.close).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no socat'));
  });

  it('starts the proxy and the bridge again after the retry window, when the first bridge start failed', async () => {
    let now = 1_000;
    const start = vi.fn(async () => fakeProxy());
    const startBridge = vi
      .fn<(port: number) => Promise<ProxyBridge>>()
      .mockRejectedValueOnce(new Error('no socat'))
      .mockResolvedValue(fakeBridge());
    const gateway = new SandboxNetworkGateway(
      source,
      '/data',
      () => undefined,
      start,
      () => now,
      undefined,
      startBridge
    );

    expect(await gateway.open({ callId: 'a' })).toBeNull();
    expect(await gateway.open({ callId: 'b' })).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);

    now += 60_000;
    const call = await gateway.open({ callId: 'c' });

    expect(call?.launch.bridge).toBeDefined();
    expect(start).toHaveBeenCalledTimes(2);
    expect(startBridge).toHaveBeenCalledTimes(2);
    await gateway.close();
  });
});

describe('platformProxyBridge', () => {
  it('is none where the sandbox shares the proxy loopback', () => {
    host.platform = 'darwin';

    expect(platformProxyBridge()).toBeNull();
  });

  it('fails to start on Linux without socat, so the proxy is unavailable rather than half-wired', async () => {
    host.platform = 'linux';
    host.socat = null;

    await expect(platformProxyBridge()?.(41_234)).rejects.toThrow(/socat/);
    expect(startProxyBridge).not.toHaveBeenCalled();
  });

  it('starts the bridge for the proxy port on Linux with socat', async () => {
    host.platform = 'linux';
    host.socat = '/usr/bin/socat';
    const bridge = fakeBridge();
    vi.mocked(startProxyBridge).mockResolvedValueOnce(bridge);

    expect(await platformProxyBridge()?.(41_234)).toBe(bridge);
    expect(startProxyBridge).toHaveBeenCalledWith(41_234);
  });
});
