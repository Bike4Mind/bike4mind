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
const limits = vi.hoisted(() => [] as { bucket?: string; limit: number; windowMs: number }[]);
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: (typeof limits)[number]) => {
    limits.push(options);
    return () => undefined;
  },
}));

const db = vi.hoisted(() => ({
  update: vi.fn(),
  updateOne: vi.fn(),
  exists: vi.fn(),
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
    exists: db.exists,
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
import { SLACK_USER_LINK_PATHS } from '@bike4mind/common/slack/userLink';
import { configureSecretsAtRest } from '@bike4mind/utils/security';
import { decryptToken, encryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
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

/** What the browser carries to the app after the person approved in Slack. */
async function approve(state: string, code = 'code-1') {
  const res = await call(callback, { query: { code, state } });
  return new URL(res._getRedirectUrl()).searchParams.get('sealed_code')!;
}

const finish = async (state: string, { userId = 'user-1', codeVerifier = VERIFIER, sealedCode = '' } = {}) =>
  call(complete, { userId, body: { sealedCode: sealedCode || (await approve(state)), state, codeVerifier } });

const slackCalls = (method: string) =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(`/${method}`));

/** Slack's answers by method; a test replaces one. */
let slack: Record<string, object>;

beforeEach(() => {
  vi.clearAllMocks();
  configureSecretsAtRest('a'.repeat(64));
  db.exists.mockResolvedValue(null);
  db.updateOne.mockResolvedValue({ matchedCount: 1 });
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

  it('limits how often one person may call each route', () => {
    expect(limits.map(({ bucket, limit, windowMs }) => [bucket, limit, windowMs])).toEqual([
      ['slack-desktop-link-start', 20, 600_000],
      ['slack-desktop-link-complete', 10, 600_000],
      ['slack-user-link-disconnect', 20, 600_000],
    ]);
  });

  it('sends the browser to Slack, back to the app on this computer, and links on completion', async () => {
    const { url, state } = await startFlow();
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.test/api/slack/oauth/user-link/callback');

    const back = await call(callback, { query: { code: 'code-1', state } });
    const loopback = new URL(back._getRedirectUrl());
    expect(loopback.origin + loopback.pathname).toBe(`http://127.0.0.1:${PORT}/slack/callback`);
    expect([...loopback.searchParams.keys()].sort()).toEqual(['sealed_code', 'state']);
    expect(loopback.href).not.toContain('code-1');
    expect(loopback.href).not.toContain(Buffer.from('code-1').toString('hex'));
    expect(fetch).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();

    const done = await finish(state, { sealedCode: loopback.searchParams.get('sealed_code')! });
    expect(done._getStatusCode()).toBe(200);
    expect(String(slackCalls('oauth.v2.access')[0][1]?.body)).toContain('code=code-1');
    expect(done._getData()).not.toContain('xoxp');
    expect(db.update).toHaveBeenCalledExactlyOnceWith(
      'user-1',
      {
        $set: {
          'slackSettings.slackUserId': 'U1',
          'slackSettings.slackTeamId': 'T1',
          'slackSettings.slackUserScopes': ['search:read'],
          'slackSettings.slackUserToken': expect.any(String),
          'slackSettings.slackTeamDomain': 'acme',
          'slackSettings.slackDisplayName': 'Alex',
          'slackSettings.slackLinkedAt': expect.any(Date),
        },
      },
      { runValidators: true }
    );
    expect(decryptToken(db.update.mock.calls[0][1].$set['slackSettings.slackUserToken'])).toBe('xoxp-secret');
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

  it("does not take a code that came back for someone else's flow", async () => {
    const theirs = await startFlow('user-2');
    const sealedCode = await approve(theirs.state, 'their-code');
    const mine = await startFlow('user-1');
    const res = await finish(mine.state, { sealedCode });
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ error: 'invalid_code' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('takes only what the callback sealed for the flow', async () => {
    const { state } = await startFlow();
    for (const sealedCode of ['code-1', encryptToken('code-1')!]) {
      expect((await finish(state, { sealedCode }))._getStatusCode()).toBeGreaterThanOrEqual(400);
    }
    expect((await finish(state, { sealedCode: `v2:${encryptToken('code-1')}` }))._getStatusCode()).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the two flows apart: neither state is accepted by the other', async () => {
    const web = generateUserLinkStateToken('user-1', 'hash', 'app-1');
    const sealedCode = await approve((await startFlow()).state);
    expect((await finish(web, { sealedCode }))._getJSONData()).toEqual({ error: 'invalid_state' });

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

  it('ends access it was given for a workspace that cannot be linked', async () => {
    db.devWorkspace.mockResolvedValue(null);
    await finish((await startFlow()).state);
    expect(slackCalls('auth.revoke')).toHaveLength(1);
    expect(slackCalls('auth.revoke')[0][1]).toMatchObject({ headers: { Authorization: 'Bearer xoxp-secret' } });
  });

  it.each([
    ['another account is linked to that person', () => db.findBySlackUserId.mockResolvedValue({ id: 'user-9' })],
    [
      'a stored link may hold the same token',
      () => {
        db.devWorkspace.mockResolvedValue(null);
        db.exists.mockResolvedValue({ _id: 'user-9' });
      },
    ],
  ])('leaves the access it was given alone when %s', async (_why, arrange) => {
    arrange();
    expect((await finish((await startFlow()).state))._getStatusCode()).toBe(400);
    expect(slackCalls('auth.revoke')).toHaveLength(0);
  });

  it('says so when this server has no Slack app', async () => {
    db.apps.mockResolvedValue([]);
    const res = await call(start, { userId: 'user-1', body: { port: PORT, codeChallenge } });
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData()).toEqual({ error: 'no_oauth_configured' });
  });
});

describe('POST /api/slack/oauth/user-link/disconnect', () => {
  const TOKEN_PATH = 'slackSettings.slackUserToken';
  const linkWith = (token: string) => ({
    slackSettings: { slackUserId: 'U1', slackUserToken: encryptToken(token) ?? undefined },
  });
  const run = (body: object = {}) => call(disconnect, { userId: 'user-1', body });
  let stored: ReturnType<typeof linkWith>;
  beforeEach(() => {
    stored = linkWith('xoxp-secret');
    db.stored.mockResolvedValue(stored);
  });

  it('ends the access with Slack, then removes everything the link stored', async () => {
    const res = await run();
    expect(res._getJSONData()).toEqual({ disconnected: true, revoked: true });
    expect(slackCalls('auth.revoke')).toHaveLength(1);
    expect(slackCalls('auth.revoke')[0][1]).toMatchObject({ headers: { Authorization: 'Bearer xoxp-secret' } });
    const [filter, update] = db.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'user-1', [TOKEN_PATH]: stored.slackSettings.slackUserToken });
    expect(Object.keys(update.$unset)).toEqual([...SLACK_USER_LINK_PATHS]);
  });

  it.each(['internal_error', 'invalid_auth', 'not_authed'])(
    'keeps the link when Slack answers %s, and removes it when asked to anyway',
    async error => {
      slack['auth.revoke'] = { ok: false, error };
      const res = await run();
      expect(res._getStatusCode()).toBe(502);
      expect(res._getJSONData()).toEqual({ error: 'slack_unconfirmed' });
      expect(db.updateOne).not.toHaveBeenCalled();
      expect((await run({ withoutSlack: true }))._getJSONData()).toEqual({ disconnected: true, revoked: false });
      expect(db.updateOne).toHaveBeenCalledTimes(1);
    }
  );

  it('does not claim to have ended access it could not read', async () => {
    const [head] = stored.slackSettings.slackUserToken!.split(':');
    db.stored.mockResolvedValue({
      slackSettings: { slackUserId: 'U1', slackUserToken: `${head}:${'0'.repeat(32)}:ab` },
    });
    expect((await run())._getStatusCode()).toBe(502);
    expect((await run({ withoutSlack: true }))._getJSONData()).toEqual({ disconnected: true, revoked: false });
    expect(slackCalls('auth.revoke')).toHaveLength(0);
  });

  it('removes a link whose access Slack already ended', async () => {
    slack['auth.revoke'] = { ok: false, error: 'token_revoked' };
    expect((await run())._getJSONData()).toEqual({ disconnected: true, revoked: true });
    expect(db.updateOne).toHaveBeenCalledTimes(1);
  });

  it('removes a link that has no token without asking Slack', async () => {
    db.stored.mockResolvedValue({ slackSettings: { slackUserId: 'U1' } });
    expect((await run())._getStatusCode()).toBe(200);
    expect(slackCalls('auth.revoke')).toHaveLength(0);
    expect(db.updateOne).toHaveBeenCalledTimes(1);
  });

  it('also removes a reconnect that stored the same token meanwhile', async () => {
    const again = linkWith('xoxp-secret');
    db.stored.mockResolvedValueOnce(stored).mockResolvedValue(again);
    db.updateOne.mockResolvedValueOnce({ matchedCount: 0 });
    expect((await run())._getJSONData()).toEqual({ disconnected: true, revoked: true });
    expect(db.updateOne.mock.calls[1][0]).toMatchObject({ [TOKEN_PATH]: again.slackSettings.slackUserToken });
    expect(slackCalls('auth.revoke')).toHaveLength(1);
  });

  it('leaves a different link made meanwhile, and says so', async () => {
    db.stored.mockResolvedValueOnce(stored).mockResolvedValue(linkWith('xoxp-new'));
    db.updateOne.mockResolvedValue({ matchedCount: 0 });
    const res = await run();
    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toEqual({ error: 'still_linked' });
    expect(db.updateOne).toHaveBeenCalledTimes(1);
  });

  it('is done when the link was removed elsewhere meanwhile', async () => {
    db.stored.mockResolvedValueOnce(stored).mockResolvedValue({ slackSettings: {} });
    db.updateOne.mockResolvedValue({ matchedCount: 0 });
    expect((await run())._getJSONData()).toEqual({ disconnected: true, revoked: true });
  });
});
