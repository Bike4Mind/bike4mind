import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_REQUEST_MAX_PAYLOAD_BYTES,
  CLIENT_REQUEST_TIMEOUT_MS,
  HOST_ERROR_CODES,
  HostRequestError,
  type HostRequestHandler,
  type HostTransport,
} from '@shared/hostProtocol';
import { SessionEventLog } from '../../main/chat/SessionEventLog';
import { ClientRequestError } from './ClientRequestRouter';
import { HostEventRelay } from './HostEventRelay';
import type { HostControl } from './hostControl';
import { createInProcessTransport } from './inProcessTransport';
import { HostServer, type HostServerRuntime } from './HostServer';

const control: HostControl = {
  facts: async () => ({
    hostId: '6f1c2a5e-8f0b-4a51-9d3e-0c7a2b4d9e11',
    hostName: 'devbox',
    hostVersion: '1.2.3',
    capabilities: ['clientRequests'],
    platform: 'linux',
    homeDirectory: '/home/dev',
  }),
  account: () => null,
  onAccountChanged: () => () => undefined,
};

const PNG = { mediaType: 'image/png', base64: 'AA==' };

type ClientOptions = { minor?: number; capabilities?: string[]; handler?: HostRequestHandler };

function setUp() {
  const runtime = {
    service: { eventsSince: () => ({ ok: true as const, events: [] }) },
    eventLog: new SessionEventLog({ epoch: 'epoch-1' }),
  } as unknown as HostServerRuntime;
  const server = new HostServer(runtime, new HostEventRelay(() => undefined), { warn: vi.fn() }, control);
  const reportError = vi.fn();
  let clients = 0;
  const client = async (options: ClientOptions = {}): Promise<HostTransport> => {
    const transport = createInProcessTransport(server, reportError);
    if (options.handler) transport.onRequest(options.handler);
    await transport.request('host/initialize', {
      clientId: `client-${++clients}`,
      clientName: 'Test',
      clientVersion: '0.0.1',
      protocol: { major: 1, minor: options.minor ?? 6 },
      ...(options.capabilities ? { clientCapabilities: options.capabilities } : {}),
    });
    return transport;
  };
  return { server, router: server.clientRequests, client, reportError };
}

/** A handler that records which client answered and replies as `answer` says. */
const answeringAs = (name: string, answered: string[], answer: () => Promise<unknown> = async () => PNG) =>
  vi.fn(async () => {
    answered.push(name);
    return answer();
  });

const rejectionOf = async (promise: Promise<unknown>): Promise<ClientRequestError> => {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  if (!(error instanceof ClientRequestError)) throw new Error(`expected a ClientRequestError, got ${String(error)}`);
  return error;
};

describe('HostServer client requests: routing', () => {
  it('asks the offering client the user focused last, and the latest to connect before any focus', async () => {
    const { router, client } = setUp();
    const answered: string[] = [];
    const first = await client({ capabilities: ['screenCapture'], handler: answeringAs('first', answered) });
    const second = await client({ capabilities: ['screenCapture'], handler: answeringAs('second', answered) });
    const bystander = await client({ capabilities: [], handler: answeringAs('bystander', answered) });

    await router.request('client/screen.capture', {});
    await first.request('client/focus', {});
    await router.request('client/screen.capture', {});
    // A focused client that does not offer the capability is passed over.
    await bystander.request('client/focus', {});
    await router.request('client/screen.capture', {});
    await second.request('client/focus', {});
    await router.request('client/screen.capture', {});

    expect(answered).toEqual(['second', 'first', 'first', 'second']);
  });

  it('sends nothing to a client that agreed to 1.3, 1.4 or 1.5, even one that lists capabilities', async () => {
    const { router, client } = setUp();
    const answered: string[] = [];
    await client({ minor: 3, capabilities: ['screenCapture'], handler: answeringAs('1.3', answered) });
    await client({ minor: 4, capabilities: ['screenCapture'], handler: answeringAs('1.4', answered) });
    await client({ minor: 5, capabilities: ['screenCapture'], handler: answeringAs('1.5', answered) });
    await client({ minor: 5, handler: answeringAs('1.5 unlisted', answered) });

    expect(router.offers('screenCapture')).toBe(false);
    expect((await rejectionOf(router.request('client/screen.capture', {}))).kind).toBe('unavailable');
    expect(answered).toEqual([]);
  });

  it('leaves a tool out of the turn without a notice when no client ever offered its capability', async () => {
    const { router, client } = setUp();
    expect(router.availability(['screenCapture'])).toEqual({ offered: [], missing: ['screenCapture'], notice: null });

    await client({ capabilities: ['screenCapture'], handler: async () => PNG });
    const availability = router.availability(['screenCapture', 'browserPane']);
    expect(availability.offered).toEqual(['screenCapture']);
    expect(availability.missing).toEqual(['browserPane']);
    expect(availability.notice).toBeNull();
  });

  it('gives a notice once the only client that offered a capability is gone', async () => {
    const { router, client } = setUp();
    const transport = await client({ capabilities: ['screenCapture'], handler: async () => PNG });
    expect(router.availability(['screenCapture']).notice).toBeNull();

    transport.close();
    const availability = router.availability(['screenCapture', 'browserPane']);
    expect(availability.offered).toEqual([]);
    expect(availability.missing).toEqual(['screenCapture', 'browserPane']);
    expect(availability.notice).toMatch(/screen capture are off for this turn/);
    expect(availability.notice).not.toContain('the browser pane');

    await client({ capabilities: ['screenCapture'], handler: async () => PNG });
    expect(router.availability(['screenCapture']).notice).toBeNull();
  });

  it('gives a notice once the only client that offered a capability re-declares without it', async () => {
    const { router, client } = setUp();
    const transport = await client({ capabilities: ['screenCapture'], handler: async () => PNG });
    expect(router.availability(['screenCapture']).notice).toBeNull();

    await transport.request('host/initialize', {
      clientId: 'client-1',
      clientName: 'Test',
      clientVersion: '0.0.1',
      protocol: { major: 1, minor: 6 },
      clientCapabilities: [],
    });
    const availability = router.availability(['screenCapture']);
    expect(availability.offered).toEqual([]);
    expect(availability.notice).toMatch(/screen capture are off for this turn/);
  });

  it('drops capability names the host does not know', async () => {
    const { router, client } = setUp();
    await client({ capabilities: ['teleport', 'modelCapture'], handler: async () => PNG });
    expect(router.offers('modelCapture')).toBe(true);
    expect(router.offers('screenCapture')).toBe(false);
  });
});

describe('HostServer client requests: answers and failures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('times a request out after 60 s as a tool error', async () => {
    const { router, client } = setUp();
    await client({ capabilities: ['screenCapture'], handler: () => new Promise(() => undefined) });

    const failed = rejectionOf(router.request('client/screen.capture', {}));
    await vi.advanceTimersByTimeAsync(CLIENT_REQUEST_TIMEOUT_MS - 1);
    let settled = false;
    void failed.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = await failed;
    expect(error.kind).toBe('timedOut');
    expect(error.message).toContain('60 s');
  });

  it('fails a request at once when its client disconnects, without waiting for the timeout', async () => {
    const { router, client } = setUp();
    let asked: () => void = () => undefined;
    const reached = new Promise<void>(resolve => {
      asked = resolve;
    });
    const transport = await client({
      capabilities: ['screenCapture'],
      handler: () => {
        asked();
        return new Promise(() => undefined);
      },
    });

    const failed = rejectionOf(router.request('client/screen.capture', {}));
    await reached;
    transport.close();

    const error = await failed;
    expect(error.kind).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses params over the 8 MiB cap before sending, and a result over it on arrival', async () => {
    const { router, client } = setUp();
    const handler = vi.fn(async () => ({
      mediaType: 'image/png',
      base64: 'A'.repeat(CLIENT_REQUEST_MAX_PAYLOAD_BYTES),
    }));
    await client({ capabilities: ['browserPane', 'screenCapture'], handler });

    const big = { sessionId: 's1', action: 'type', args: { text: 'A'.repeat(CLIENT_REQUEST_MAX_PAYLOAD_BYTES) } };
    expect((await rejectionOf(router.request('client/browser.invoke', big))).kind).toBe('tooLarge');
    expect(handler).not.toHaveBeenCalled();

    expect((await rejectionOf(router.request('client/screen.capture', {}))).kind).toBe('tooLarge');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("passes a client's refusal on with its code, and refuses a malformed answer", async () => {
    const { router, client } = setUp();
    const answers: Array<() => unknown> = [
      () => {
        throw new HostRequestError({ code: HOST_ERROR_CODES.capabilityUnavailable, message: 'no window' });
      },
      () => ({ mediaType: 'image/png' }),
    ];
    await client({ capabilities: ['screenCapture'], handler: async () => answers.shift()?.() });

    const refused = await rejectionOf(router.request('client/screen.capture', {}));
    expect(refused).toMatchObject({ kind: 'refused', code: HOST_ERROR_CODES.capabilityUnavailable });
    expect(refused.message).toBe('no window');
    expect((await rejectionOf(router.request('client/screen.capture', {}))).kind).toBe('invalidResult');
  });

  it("keeps the host's request ids apart from the client's while both are in flight", async () => {
    const { router, client } = setUp();
    let release: (value: unknown) => void = () => undefined;
    const transport = await client({
      capabilities: ['screenCapture'],
      handler: () =>
        new Promise(resolve => {
          release = resolve;
        }),
    });

    const hostAsked = router.request('client/screen.capture', {});
    await vi.advanceTimersByTimeAsync(0);
    // The client's own request is answered while the host's is still waiting on the client.
    await expect(transport.request('client/focus', {})).resolves.toEqual({});
    release(PNG);
    await expect(hostAsked).resolves.toEqual(PNG);
  });
});

describe('HostServer client requests: who is offered the screen', () => {
  it('offers screen capture to a client that lists it', async () => {
    const { router, client } = setUp();
    await client({ capabilities: ['screenCapture'] });
    expect(router.offers('screenCapture')).toBe(true);
  });

  it('sends nothing to a client that does not list it, and says nothing when none ever did', async () => {
    const { router, client } = setUp();
    const handler = vi.fn(async () => PNG);
    await client({ capabilities: ['browserPane'], handler });
    expect(router.offers('screenCapture')).toBe(false);
    await expect(router.request('client/screen.list', {})).rejects.toMatchObject({ kind: 'unavailable' });
    expect(handler).not.toHaveBeenCalled();
    expect(router.availability(['screenCapture']).notice).toBeNull();
  });

  it('never offers it over a connection that lists no client capabilities, as a remote host sees the app', async () => {
    const { router, client } = setUp();
    await client();
    expect(router.offers('screenCapture')).toBe(false);
    expect(router.availability(['screenCapture'])).toEqual({ offered: [], missing: ['screenCapture'], notice: null });
  });
});
