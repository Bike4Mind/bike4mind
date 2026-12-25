import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * The Desktop link end to end over its three routes: start, the browser callback, complete. The state
 * token, the nonce cookie and the verifier check are real; Slack and the database are stubbed.
 */
vi.mock('@server/middlewares/baseApi', () => import('@server/qa/testing/baseApiStub'));
vi.mock('@bike4mind/observability', () => {
  const methods = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    Logger: Object.assign(
      vi.fn(function () {
        return methods;
      }),
      methods
    ),
  };
});
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { JWT_SECRET: 'test-secret' } }));
vi.mock('@bike4mind/server-utils/integrations/integrationAuditLogger', () => ({
  IntegrationAuditLogger: {
    create: () => ({ failure: vi.fn(), success: vi.fn(), setUserId: vi.fn(), setWorkspaceId: vi.fn() }),
  },
}));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({
  encryptToken: (token: string) => `encrypted:${token}`,
  decryptToken: (token: string) => token.replace(/^encrypted:/, ''),
}));

const db = vi.hoisted(() => ({
  update: vi.fn(),
  updateOne: vi.fn(),
  stored: vi.fn(),
  findBySlackUserId: vi.fn(),
  devWorkspace: vi.fn(),
  orgWorkspace: vi.fn(),
  apps: vi.fn(),
}));
vi.mock('@bike4mind/database/auth', () => ({
  User: {
    findByIdAndUpdate: db.update,
    updateOne: db.updateOne,
    findById: () => ({ select: db.stored }),
  },
  userRepository: { findBySlackUserId: db.findBySlackUserId },
}));
vi.mock('@bike4mind/database/infra', () => ({
  slackDevWorkspaceRepository: { findBySlackTeamIdWithToken: db.devWorkspace },
  orgSlackWorkspaceRepository: { findBySlackTeamId: db.orgWorkspace },
}));
vi.mock('@bike4mind/server-utils/integrations/slack/slackPackageInit', async () => {
  const { configureSlackPackage } = await import('@bike4mind/slack');
  const jwtStateStore = await import('@bike4mind/server-utils/auth/jwtStateStore');
  return {
    initializeSlackPackage: () =>
      configureSlackPackage(
        { jwtStateStore } as never,
        {
          slackDevWorkspaceRepository: {
            findAllActiveWithCredentials: db.apps,
            findByIdWithCredentials: async (id: string) =>
              ((await db.apps()) as { id: string }[]).find(app => app.id === id),
          },
        } as never
      ),
  };
});

import start from '@pages/api/slack/oauth/user-link/desktop/start';
import complete from '@pages/api/slack/oauth/user-link/desktop/complete';
import disconnect from '@pages/api/slack/oauth/user-link/disconnect';
import callback from '@pages/api/slack/oauth/user-link/callback';
import { baseApiOptions } from '@server/qa/testing/baseApiStub';
import { generateUserLinkStateToken } from '@bike4mind/slack';
import { issueStateNonce, NONCE_SLOT } from '@bike4mind/server-utils/auth/oauthFlowCookie';

const VERIFIER = 'v'.repeat(43);
const codeChallenge = createHash('sha256').update(VERIFIER).digest('base64url');
const PORT = 51234;

type Handler = (req: unknown, res: unknown) => Promise<void>;
async function call(
  handler: unknown,
  { userId, ...request }: { userId?: string; body?: object; query?: object; headers?: Record<string, string> }
) {
  const { req, res } = createMocks({
    method: request.body ? 'POST' : 'GET',
    ...request,
    headers: { host: 'app.example.test', ...request.headers },
  } as never);
  Object.assign(req, {
    ...(userId ? { user: { id: userId } } : {}),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  });
  await (handler as Handler)(req, res);
  return res;
}

async function startFlow(userId = 'user-1') {
  const res = await call(start, { userId, body: { port: PORT, codeChallenge } });
  const url = new URL(res._getJSONData().redirectUrl);
  return { url, state: url.searchParams.get('state')! };
}

const finish = (state: string, { userId = 'user-1', codeVerifier = VERIFIER } = {}) =>
  call(complete, { userId, body: { code: 'code-1', state, codeVerifier } });

/** Slack's answers by method; a test replaces one. */
let slack: Record<string, object>;

beforeEach(() => {
  vi.clearAllMocks();
  db.apps.mockResolvedValue([
    { id: 'app-1', slackClientId: 'client-id', slackClientSecret: 'client-secret', slackTeamId: 'T1', name: 'Acme' },
  ]);
  db.devWorkspace.mockResolvedValue({ name: 'Acme' });
  db.orgWorkspace.mockResolvedValue(null);
  db.findBySlackUserId.mockResolvedValue(null);
  slack = {
    'oauth.v2.access': {
      ok: true,
      authed_user: { id: 'U1', access_token: 'xoxp-secret', scope: 'search:read' },
      team: { id: 'T1', name: 'Acme' },
    },
    'auth.test': { ok: true, url: 'https://acme.slack.com/', user: 'alex' },
    'users.info': { ok: true, user: { real_name: 'Alex Kim', profile: { display_name: 'Alex' } } },
    'auth.revoke': { ok: true, revoked: true },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => slack[url.split('/').pop()!] }))
  );
});

describe('the Desktop Slack link', () => {
  it('accepts a signed-in session only, never an API key', () => {
    expect(baseApiOptions.filter(options => (options as { auth?: unknown }).auth === 'jwtOnly')).toHaveLength(3);
  });

  it('sends the browser to Slack, back to the app on this computer, and links on completion', async () => {
    const { url, state } = await startFlow();
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.test/api/slack/oauth/user-link/callback');

    const back = await call(callback, { query: { code: 'code-1', state } });
    const loopback = new URL(back._getRedirectUrl());
    expect(loopback.origin + loopback.pathname).toBe(`http://127.0.0.1:${PORT}/slack/callback`);
    expect(Object.fromEntries(loopback.searchParams)).toEqual({ state, code: 'code-1' });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();

    const done = await finish(state);
    expect(done._getStatusCode()).toBe(200);
    expect(done._getData()).not.toContain('xoxp');
    expect(db.update).toHaveBeenCalledExactlyOnceWith(
      'user-1',
      {
        $set: {
          'slackSettings.slackUserId': 'U1',
          'slackSettings.slackTeamId': 'T1',
          'slackSettings.slackUserScopes': ['search:read'],
          'slackSettings.slackUserToken': 'encrypted:xoxp-secret',
          'slackSettings.slackTeamDomain': 'acme',
          'slackSettings.slackDisplayName': 'Alex',
          'slackSettings.slackLinkedAt': expect.any(Date),
        },
      },
      { runValidators: true }
    );
  });

  it('still links when Slack does not give the names', async () => {
    slack['auth.test'] = { ok: false, error: 'ratelimited' };
    slack['users.info'] = { ok: false, error: 'missing_scope' };
    const { state } = await startFlow();
    expect((await finish(state))._getStatusCode()).toBe(200);
    expect(db.update.mock.calls[0][1].$set).toMatchObject({
      'slackSettings.slackTeamDomain': null,
      'slackSettings.slackDisplayName': null,
    });
  });

  it.each([
    ['another user', { userId: 'user-2' }],
    ['another app', { codeVerifier: 'w'.repeat(43) }],
  ])('is not completed by %s', async (_who, by) => {
    const { state } = await startFlow();
    const res = await finish(state, by);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ error: 'invalid_state' });
    expect(fetch).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('keeps the two flows apart: neither state is accepted by the other', async () => {
    const web = generateUserLinkStateToken('user-1', 'hash', 'app-1');
    expect((await finish(web))._getJSONData()).toEqual({ error: 'invalid_state' });

    const { state } = await startFlow();
    const [header, payload, signature] = state.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, port: 80 })).toString('base64url');
    const res = await call(callback, { query: { code: 'c', state: `${header}.${forged}.${signature}` } });
    expect(res._getRedirectUrl()).toBe('/profile?tab=integrations&slack_error=invalid_state');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('leaves the web flow bound to the browser that started it', async () => {
    const issued = createMocks();
    const hash = issueStateNonce(issued.res as never, NONCE_SLOT.slackUserLink);
    const cookie = [issued.res.getHeader('Set-Cookie')].flat().map(String)[0].split(';')[0];
    const query = { code: 'code-1', state: generateUserLinkStateToken('user-1', hash, 'app-1') };

    const elsewhere = await call(callback, { query });
    expect(elsewhere._getRedirectUrl()).toBe('/profile?tab=integrations&slack_error=invalid_state');
    expect(db.update).not.toHaveBeenCalled();

    const here = await call(callback, { query, headers: { cookie } });
    expect(here._getRedirectUrl()).toBe('/profile?tab=integrations&slack_linked=true');
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('brings a cancel in Slack back to the app', async () => {
    const { state } = await startFlow();
    const res = await call(callback, { query: { error: 'access_denied', state } });
    expect(new URL(res._getRedirectUrl()).searchParams.get('error')).toBe('access_denied');
  });

  it.each([
    ['already_linked', () => db.findBySlackUserId.mockResolvedValue({ id: 'user-9' })],
    ['workspace_not_connected', () => db.devWorkspace.mockResolvedValue(null)],
    ['invalid_code', () => (slack['oauth.v2.access'] = { ok: false, error: 'invalid_code' })],
  ])('names the reason when it cannot link: %s', async (error, arrange) => {
    const { state } = await startFlow();
    arrange();
    const res = await finish(state);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ error });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('says so when this server has no Slack app', async () => {
    db.apps.mockResolvedValue([]);
    const res = await call(start, { userId: 'user-1', body: { port: PORT, codeChallenge } });
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ error: 'no_oauth_configured' });
  });
});

describe('POST /api/slack/oauth/user-link/disconnect', () => {
  const revoked = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('auth.revoke'));
  beforeEach(() => db.stored.mockResolvedValue({ slackSettings: { slackUserToken: 'encrypted:xoxp-secret' } }));

  it('revokes the token with Slack, then removes the link made with that token', async () => {
    const res = await call(disconnect, { userId: 'user-1', body: {} });
    expect(res._getJSONData()).toEqual({ disconnected: true });
    expect(revoked()).toHaveLength(1);
    expect(revoked()[0][1]).toMatchObject({ headers: { Authorization: 'Bearer xoxp-secret' } });
    const [filter, update] = db.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'user-1', 'slackSettings.slackUserToken': 'encrypted:xoxp-secret' });
    expect(Object.keys(update.$unset)).toEqual(
      expect.arrayContaining(['slackSettings.slackUserId', 'slackSettings.slackUserToken'])
    );
  });

  it('keeps the link when Slack could not revoke it', async () => {
    slack['auth.revoke'] = { ok: false, error: 'internal_error' };
    const res = await call(disconnect, { userId: 'user-1', body: {} });
    expect(res._getStatusCode()).toBe(502);
    expect(db.updateOne).not.toHaveBeenCalled();
  });

  it('removes a link whose token Slack already ended', async () => {
    slack['auth.revoke'] = { ok: false, error: 'token_revoked' };
    expect((await call(disconnect, { userId: 'user-1', body: {} }))._getStatusCode()).toBe(200);
    expect(db.updateOne).toHaveBeenCalledTimes(1);
  });

  it('removes a link that has no token without asking Slack', async () => {
    db.stored.mockResolvedValue({ slackSettings: { slackUserId: 'U1' } });
    expect((await call(disconnect, { userId: 'user-1', body: {} }))._getStatusCode()).toBe(200);
    expect(revoked()).toHaveLength(0);
    expect(db.updateOne).toHaveBeenCalledTimes(1);
  });
});
