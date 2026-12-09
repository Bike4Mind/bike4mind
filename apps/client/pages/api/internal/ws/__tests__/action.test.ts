import { describe, it, expect, vi, beforeEach } from 'vitest';

// The self-host WS bridge is wrapped in baseApi; collapse it to a bare handler so the
// credential-forwarding logic can be tested without the auth/DB middleware chain.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: vi.fn(() => ({
    post: vi.fn((handler: (req: unknown, res: unknown) => Promise<unknown>) => handler),
  })),
}));

vi.mock('sst', () => ({
  Resource: { websocket: { managementEndpoint: 'https://ws.example.com/dev' } },
}));

const { connectFunc, disconnectFunc, subscribeFunc, unsubscribeFunc, reauthFunc, agentExecuteFunc, sendAgentEvent } =
  vi.hoisted(() => ({
    connectFunc: vi.fn().mockResolvedValue({ statusCode: 200 }),
    disconnectFunc: vi.fn().mockResolvedValue({ statusCode: 200 }),
    subscribeFunc: vi.fn().mockResolvedValue({ statusCode: 200 }),
    unsubscribeFunc: vi.fn().mockResolvedValue({ statusCode: 200 }),
    reauthFunc: vi.fn().mockResolvedValue({ statusCode: 200 }),
    agentExecuteFunc: vi.fn().mockResolvedValue({ statusCode: 200 }),
    sendAgentEvent: vi.fn().mockResolvedValue(undefined),
  }));
vi.mock('@server/websocket/connect', () => ({ func: connectFunc }));
vi.mock('@server/websocket/disconnect', () => ({ func: disconnectFunc }));
vi.mock('@server/websocket/dataSubscribeRequest', () => ({ func: subscribeFunc }));
vi.mock('@server/websocket/dataUnsubscribeRequest', () => ({ func: unsubscribeFunc }));
vi.mock('@server/websocket/reauthConnection', () => ({ func: reauthFunc }));
vi.mock('@server/websocket/agentExecute', () => ({ func: agentExecuteFunc }));
vi.mock('@bike4mind/server-utils/agentExecution/sendAgentEvent', () => ({ sendAgentEvent }));

import handler from '../[action]';

const SECRET = 'internal-ws-secret-value';

const makeRes = () => {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

const callBridge = (action: string, body: Record<string, unknown>) => {
  const req = {
    query: { action },
    headers: { 'x-internal-ws-secret': SECRET },
    body,
  };
  const res = makeRes();
  return (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res).then(() => res);
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.B4M_SELF_HOST = 'true';
  process.env.INTERNAL_WS_SECRET = SECRET;
  process.env.AGENT_EXECUTOR_SERVICE = 'http://agentexecutor:8080';
});

describe('self-host ws bridge: connect', () => {
  it('forwards live destination metadata with the authenticated ticket', async () => {
    await callBridge('connect', { connectionId: 'c1', ticket: 't', handoffPlatform: 'desktop', handoffName: 'Mac' });
    expect(connectFunc.mock.calls[0][0].queryStringParameters).toEqual({
      ticket: 't',
      handoffPlatform: 'desktop',
      handoffName: 'Mac',
    });
  });
  it('forwards the browser ticket as queryStringParameters.ticket (not token)', async () => {
    await callBridge('connect', { connectionId: 'c1', ticket: 'single-use-ticket' });

    expect(connectFunc).toHaveBeenCalledOnce();
    const event = connectFunc.mock.calls[0][0] as { queryStringParameters: Record<string, string> };
    // connect.func's resolveWebTicket reads queryStringParameters.ticket; forwarding it under any
    // other key (the old `token`) leaves the browser socket credential-less and rejected.
    expect(event.queryStringParameters).toEqual({ ticket: 'single-use-ticket' });
    expect(event.queryStringParameters).not.toHaveProperty('token');
  });

  it('forwards no query params when the browser sent no ticket (CLI header path)', async () => {
    await callBridge('connect', {
      connectionId: 'c2',
      headers: { 'sec-websocket-protocol': 'access_token.jwt' },
    });

    const event = connectFunc.mock.calls[0][0] as {
      queryStringParameters: Record<string, string>;
      headers: Record<string, string>;
    };
    expect(event.queryStringParameters).toEqual({});
    expect(event.headers).toEqual({ 'sec-websocket-protocol': 'access_token.jwt' });
  });

  it('rejects a request with a bad internal secret', async () => {
    const req = {
      query: { action: 'connect' },
      headers: { 'x-internal-ws-secret': 'wrong-length-secret-xxxxxx' },
      body: { connectionId: 'c3', ticket: 't' },
    };
    const res = makeRes();
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
    expect(res.statusCode).toBe(401);
    expect(connectFunc).not.toHaveBeenCalled();
  });

  it('rejects every request while the internal secret is the example placeholder', async () => {
    const placeholder = 'change-me-openssl-rand-hex-32';
    process.env.INTERNAL_WS_SECRET = placeholder;
    const req = {
      query: { action: 'connect' },
      headers: { 'x-internal-ws-secret': placeholder },
      body: { connectionId: 'c4', ticket: 't' },
    };
    const res = makeRes();
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
    expect(res.statusCode).toBe(401);
    expect(connectFunc).not.toHaveBeenCalled();
  });
});

describe('self-host ws bridge: message', () => {
  it('forwards a reauth_connection frame to the reauth handler', async () => {
    const body = JSON.stringify({ action: 'reauth_connection', accessToken: 'jwt' });
    const res = await callBridge('message', { connectionId: 'c4', body });

    expect(reauthFunc).toHaveBeenCalledOnce();
    expect(reauthFunc.mock.calls[0][0]).toEqual({ requestContext: { connectionId: 'c4' }, body });
    expect(subscribeFunc).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });
});

describe('self-host ws bridge: agent_execute', () => {
  it.each(['start', 'abort', 'permission_response', 'gate_response', 'reconnect'])(
    'forwards a %s frame to the agent_execute handler',
    async command => {
      const body = JSON.stringify({ action: 'agent_execute', command, accessToken: 'jwt' });
      const res = await callBridge('message', { connectionId: 'c5', body });

      expect(agentExecuteFunc).toHaveBeenCalledOnce();
      expect(agentExecuteFunc.mock.calls[0][0]).toEqual({ requestContext: { connectionId: 'c5' }, body });
      expect(sendAgentEvent).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toHaveProperty('ignored');
    }
  );

  it('answers a start with agent_error on the management endpoint when no executor is configured', async () => {
    delete process.env.AGENT_EXECUTOR_SERVICE;
    const body = JSON.stringify({ action: 'agent_execute', command: 'start', accessToken: 'jwt' });
    const res = await callBridge('message', { connectionId: 'c6', body });

    expect(agentExecuteFunc).not.toHaveBeenCalled();
    expect(sendAgentEvent).toHaveBeenCalledOnce();
    expect(sendAgentEvent.mock.calls[0][0]).toBe('c6');
    expect(sendAgentEvent.mock.calls[0][1]).toBe('https://ws.example.com/dev');
    expect(sendAgentEvent.mock.calls[0][2]).toMatchObject({ action: 'agent_error' });
    expect(res.statusCode).toBe(200);
  });

  it('still forwards a reconnect when no executor is configured', async () => {
    delete process.env.AGENT_EXECUTOR_SERVICE;
    const body = JSON.stringify({ action: 'agent_execute', command: 'reconnect', accessToken: 'jwt' });
    await callBridge('message', { connectionId: 'c7', body });

    expect(agentExecuteFunc).toHaveBeenCalledOnce();
    expect(sendAgentEvent).not.toHaveBeenCalled();
  });

  it('does not run the handler without the internal secret', async () => {
    const req = {
      query: { action: 'message' },
      headers: { 'x-internal-ws-secret': 'nope' },
      body: { connectionId: 'c8', body: JSON.stringify({ action: 'agent_execute', command: 'start' }) },
    };
    const res = makeRes();
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
    expect(res.statusCode).toBe(401);
    expect(agentExecuteFunc).not.toHaveBeenCalled();
    expect(sendAgentEvent).not.toHaveBeenCalled();
  });
});
