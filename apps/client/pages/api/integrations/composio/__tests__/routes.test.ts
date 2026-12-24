// @vitest-environment node
import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks, type RequestMethod } from 'node-mocks-http';
import { getComposioIntegration, type ComposioIntegration } from '@bike4mind/common';
import { signComposioState } from '@bike4mind/server-utils/integrations/composio/composioState';

const mocks = vi.hoisted(() => ({
  getComposioConfig: vi.fn(),
  createConnectLink: vi.fn(),
  listConnectedAccounts: vi.fn(),
  findUserAccount: vi.fn(),
  disconnect: vi.fn(),
  resolveCustomMcpContext: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options?: { auth?: boolean }) => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: { method?: string }, res: unknown) =>
        handlers[req.method ?? 'GET']?.(Object.assign(req, { logger: mocks.logger }), res),
      {
        options,
        use: () => chain,
        get: (fn: (req: unknown, res: unknown) => unknown) => ((handlers.GET = fn), chain),
        post: (fn: (req: unknown, res: unknown) => unknown) => ((handlers.POST = fn), chain),
        delete: (fn: (req: unknown, res: unknown) => unknown) => ((handlers.DELETE = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { JWT_SECRET: 'test-secret' } }));
vi.mock('@bike4mind/server-utils/integrations/composio/composioConfig', () => ({
  getComposioConfig: mocks.getComposioConfig,
  composioCallbackUrl: (state: string) => `https://app.test/api/integrations/composio/callback?state=${state}`,
}));
vi.mock('@bike4mind/server-utils/integrations/composio/composioClient', async importOriginal => ({
  ...(await importOriginal<object>()),
  ComposioClient: class {
    createConnectLink = mocks.createConnectLink;
    listConnectedAccounts = mocks.listConnectedAccounts;
    findUserAccount = mocks.findUserAccount;
    disconnect = mocks.disconnect;
  },
}));
vi.mock('@bike4mind/server-utils/mcpConnections/customMcpAccess', () => ({
  resolveCustomMcpContext: mocks.resolveCustomMcpContext,
}));
vi.mock('@server/integrations/github/webhookUtils', () => ({
  PayloadTooLargeError: class extends Error {},
  getRawBody: async (req: { rawBody: string }) => Buffer.from(req.rawBody),
}));

import connect from '../connect';
import callback from '../callback';
import status from '../status';
import disconnect from '../disconnect';
import webhook from '../webhook';

type Route = ((req: unknown, res: unknown) => Promise<unknown>) & { options?: { auth?: boolean } };

async function call(
  route: unknown,
  init: {
    method: RequestMethod;
    body?: unknown;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    rawBody?: string;
  }
) {
  const { req, res } = createMocks({
    method: init.method,
    body: init.body as Record<string, unknown>,
    query: init.query,
    headers: init.headers,
  });
  Object.assign(req, { user: { id: 'session-user' }, rawBody: init.rawBody ?? '' });
  await (route as Route)(req, res);
  return res;
}

const enabled = (...ids: string[]) =>
  ids.map(id => getComposioIntegration(id)).filter((i): i is ComposioIntegration => i !== undefined);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getComposioConfig.mockResolvedValue({
    apiKey: 'k',
    webhookSecret: 'whsec-test',
    enabledIntegrations: enabled('gmail'),
  });
  mocks.createConnectLink.mockResolvedValue({
    redirectUrl: 'https://connect.composio.dev/x',
    connectedAccountId: 'ca_1',
  });
  mocks.listConnectedAccounts.mockResolvedValue([{ id: 'ca_1', status: 'ACTIVE', toolkit: 'gmail' }]);
  mocks.findUserAccount.mockResolvedValue({ id: 'ca_1', status: 'ACTIVE', toolkit: 'gmail' });
  mocks.disconnect.mockResolvedValue(true);
  mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [{ mode: 'any' }] });
});

describe('composio routes', () => {
  it('require a signed-in user except the callback and webhook', () => {
    for (const route of [connect, status, disconnect]) expect((route as Route).options?.auth).not.toBe(false);
    for (const route of [callback, webhook]) expect((route as Route).options?.auth).toBe(false);
  });

  it('answer not found when Composio is off', async () => {
    mocks.getComposioConfig.mockResolvedValue(null);
    const responses = await Promise.all([
      call(connect, { method: 'POST', body: { integration: 'gmail' } }),
      call(callback, { method: 'GET', query: {} }),
      call(status, { method: 'GET' }),
      call(disconnect, { method: 'DELETE', body: { connectedAccountId: 'ca_1' } }),
      call(webhook, { method: 'POST', rawBody: '{}' }),
    ]);
    for (const res of responses) expect(res._getStatusCode()).toBe(404);
    expect(mocks.createConnectLink).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });
});

describe('POST /api/integrations/composio/connect', () => {
  it('rejects an app that is not a Composio catalog entry', async () => {
    for (const integration of ['github', 'GMAIL_SEND_EMAIL', 'notion', undefined]) {
      const res = await call(connect, { method: 'POST', body: { integration } });
      expect(res._getStatusCode()).toBe(400);
    }
    expect(mocks.createConnectLink).not.toHaveBeenCalled();
  });

  it('refuses every app when none is enabled, with the same answer as an unknown id', async () => {
    mocks.getComposioConfig.mockResolvedValue({ apiKey: 'k', enabledIntegrations: [] });
    const unknown = await call(connect, { method: 'POST', body: { integration: 'github' } });
    const disabled = await call(connect, { method: 'POST', body: { integration: 'gmail' } });
    expect(disabled._getStatusCode()).toBe(400);
    expect(disabled._getJSONData()).toEqual(unknown._getJSONData());
    expect(mocks.createConnectLink).not.toHaveBeenCalled();
  });

  it('links only the enabled app', async () => {
    const asana = await call(connect, { method: 'POST', body: { integration: 'asana' } });
    expect(asana._getStatusCode()).toBe(400);
    const gmail = await call(connect, { method: 'POST', body: { integration: 'gmail' } });
    expect(gmail._getStatusCode()).toBe(200);
    expect(mocks.createConnectLink).toHaveBeenCalledTimes(1);
  });

  it.each(['off', 'presets_only', 'allowlist'])('refuses with 403 when an org policy is %s', async mode => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [{ mode }] });
    await expect(call(connect, { method: 'POST', body: { integration: 'gmail' } })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mocks.createConnectLink).not.toHaveBeenCalled();
  });

  it('refuses with a policy_blocked reason when the org policy is unreadable', async () => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [], disabledReason: 'org_policy_invalid' });
    await expect(call(connect, { method: 'POST', body: { integration: 'gmail' } })).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { code: 'policy_blocked', reason: 'org_policy_invalid' },
    });
  });

  it('links the session user with the catalog toolkit, ignoring a user id in the body', async () => {
    const res = await call(connect, { method: 'POST', body: { integration: 'gmail', userId: 'other-user' } });
    expect(res._getJSONData()).toEqual({ redirectUrl: 'https://connect.composio.dev/x' });
    const [userId, toolkit, callbackUrl] = mocks.createConnectLink.mock.calls[0];
    expect(userId).toBe('session-user');
    expect(toolkit).toBe('gmail');
    expect(callbackUrl).toMatch(/^https:\/\/app\.test\/api\/integrations\/composio\/callback\?state=/);
    expect(String(res.getHeader('set-cookie'))).toContain('b4m_oauth_nonce_composio-connect=');
  });
});

describe('GET /api/integrations/composio/callback', () => {
  const nonce = 'browser-nonce';
  const cookie = `b4m_oauth_nonce_composio-connect=${nonce}`;
  const state = (overrides: Partial<Parameters<typeof signComposioState>[0]> = {}) =>
    signComposioState(
      {
        userId: 'state-user',
        integration: 'gmail',
        ts: Date.now(),
        nh: createHash('sha256').update(nonce).digest('hex'),
        ...overrides,
      },
      'test-secret'
    );

  it('verifies the account for the user in the signed state, then redirects to integrations', async () => {
    const res = await call(callback, {
      method: 'GET',
      query: { state: state(), status: 'success', connected_account_id: 'ca_1' },
      headers: { cookie },
    });
    expect(mocks.findUserAccount).toHaveBeenCalledWith('state-user', 'ca_1', {
      toolkit: 'gmail',
      statuses: ['ACTIVE'],
    });
    expect(res._getRedirectUrl()).toBe('/profile?tab=integrations&composio=connected&app=gmail');
  });

  it('fails when Composio does not list the account as ACTIVE for that user', async () => {
    mocks.findUserAccount.mockResolvedValue(null);
    const res = await call(callback, {
      method: 'GET',
      query: { state: state(), status: 'success', connected_account_id: 'ca_other' },
      headers: { cookie },
    });
    expect(res._getRedirectUrl()).toBe('/profile?tab=integrations&composio=error');
  });

  it('fails without the browser nonce cookie or with a forged state, without asking Composio', async () => {
    const noCookie = await call(callback, {
      method: 'GET',
      query: { state: state(), connected_account_id: 'ca_1' },
    });
    const forged = await call(callback, {
      method: 'GET',
      query: { state: `${state().split('.')[0]}.AAAA`, connected_account_id: 'ca_1' },
      headers: { cookie },
    });
    for (const res of [noCookie, forged])
      expect(res._getRedirectUrl()).toBe('/profile?tab=integrations&composio=error');
    expect(mocks.findUserAccount).not.toHaveBeenCalled();
  });
});

describe('GET /api/integrations/composio/status', () => {
  it('lists the session user accounts only', async () => {
    const res = await call(status, { method: 'GET', query: { userId: 'other-user' } });
    expect(mocks.listConnectedAccounts.mock.calls[0][0]).toBe('session-user');
    expect(res._getJSONData()).toEqual({
      connections: [{ integration: 'gmail', connectedAccountId: 'ca_1', status: 'ACTIVE' }],
      enabledApps: ['gmail'],
    });
  });

  it('still lists a connection for an app that is not enabled', async () => {
    mocks.getComposioConfig.mockResolvedValue({ apiKey: 'k', enabledIntegrations: [] });
    const res = await call(status, { method: 'GET' });
    expect(res._getJSONData()).toEqual({
      connections: [{ integration: 'gmail', connectedAccountId: 'ca_1', status: 'ACTIVE' }],
      enabledApps: [],
    });
  });
});

describe('DELETE /api/integrations/composio/disconnect', () => {
  it('disconnects for the session user, ignoring a user id in the body', async () => {
    const res = await call(disconnect, {
      method: 'DELETE',
      body: { connectedAccountId: 'ca_1', userId: 'other-user' },
    });
    expect(mocks.disconnect).toHaveBeenCalledWith('session-user', 'ca_1');
    expect(res._getJSONData()).toEqual({ success: true });
  });

  it('answers not found for an account the user does not own', async () => {
    mocks.disconnect.mockResolvedValue(false);
    const res = await call(disconnect, { method: 'DELETE', body: { connectedAccountId: 'ca_9' } });
    expect(res._getStatusCode()).toBe(404);
  });

  it('rejects a malformed account id', async () => {
    const res = await call(disconnect, { method: 'DELETE', body: { connectedAccountId: '../x' } });
    expect(res._getStatusCode()).toBe(400);
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });
});

describe('POST /api/integrations/composio/webhook', () => {
  it('rejects a delivery with a bad signature', async () => {
    const res = await call(webhook, {
      method: 'POST',
      rawBody: '{"type":"composio.connected_account.expired"}',
      headers: {
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(Math.floor(Date.now() / 1000)),
        'webhook-signature': 'v1,AAAA',
      },
    });
    expect(res._getStatusCode()).toBe(401);
  });

  it('accepts a signed delivery', async () => {
    const { createHmac } = await import('crypto');
    const rawBody = JSON.stringify({
      type: 'composio.connected_account.expired',
      data: { id: 'ca_1', status: 'EXPIRED', toolkit: { slug: 'gmail' } },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', 'whsec-test').update(`msg_1.${ts}.${rawBody}`).digest('base64');
    const res = await call(webhook, {
      method: 'POST',
      rawBody,
      headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': ts, 'webhook-signature': `v1,${signature}` },
    });
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'Composio connected account event',
      expect.objectContaining({ type: 'composio.connected_account.expired', connectedAccountId: 'ca_1' })
    );
  });
});
