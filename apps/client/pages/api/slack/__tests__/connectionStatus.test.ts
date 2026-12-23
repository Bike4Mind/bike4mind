// @vitest-environment node
import { createMocks } from 'node-mocks-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SLACK_USER_SCOPES } from '@bike4mind/common/slack/userLink';

const { findById, select, devFind, orgFind, baseApiOptions } = vi.hoisted(() => {
  const select = vi.fn();
  return {
    select,
    findById: vi.fn(() => ({ select })),
    devFind: vi.fn(),
    orgFind: vi.fn(),
    baseApiOptions: [] as unknown[],
  };
});

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = (handler: unknown) => handler;
    return chain;
  },
}));
vi.mock('@bike4mind/database/auth', () => ({ User: { findById } }));
vi.mock('@bike4mind/database/infra', () => ({
  slackDevWorkspaceRepository: { findBySlackTeamId: devFind },
  orgSlackWorkspaceRepository: { findBySlackTeamId: orgFind },
}));

const { default: handler } = await import('../connection-status');

const get = async () => {
  const { req, res } = createMocks({ method: 'GET' });
  Object.assign(req, { user: { id: 'user-1' } });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

const linkedSettings = {
  slackUserId: 'U1',
  slackTeamId: 'T1',
  slackUserScopes: [...SLACK_USER_SCOPES],
  slackUserToken: 'encrypted-token',
};

describe('GET /api/slack/connection-status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    devFind.mockResolvedValue(null);
    orgFind.mockResolvedValue(null);
  });

  it('is JWT-only, so an API key never reaches it', () => {
    expect(baseApiOptions).toEqual([expect.objectContaining({ auth: 'jwtOnly' })]);
  });

  it('reports not_connected for a user with no Slack link, without a workspace lookup', async () => {
    select.mockResolvedValue({ slackSettings: undefined });
    const res = await get();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ status: 'not_connected', workspaceName: null, toolCount: 0 });
    expect(devFind).not.toHaveBeenCalled();
  });

  it('reads only the caller, including the token field it needs to see', async () => {
    select.mockResolvedValue({ slackSettings: linkedSettings });
    await get();
    expect(findById).toHaveBeenCalledWith('user-1');
    expect(select).toHaveBeenCalledWith(expect.stringContaining('+slackSettings.slackUserToken'));
  });

  it('reports connected with the system workspace name and never returns the token', async () => {
    select.mockResolvedValue({ slackSettings: linkedSettings });
    devFind.mockResolvedValue({ name: 'Acme' });
    const res = await get();
    const body = res._getJSONData();
    expect(body).toEqual({ status: 'connected', workspaceName: 'Acme', toolCount: 4 });
    expect(JSON.stringify(body)).not.toContain('encrypted-token');
    expect(res.getHeader('Cache-Control')).toBe('no-store');
  });

  it('falls back to an org-installed workspace', async () => {
    select.mockResolvedValue({ slackSettings: linkedSettings });
    orgFind.mockResolvedValue({ slackTeamName: 'Org Team' });
    const res = await get();
    expect(res._getJSONData()).toMatchObject({ status: 'connected', workspaceName: 'Org Team' });
  });

  it('reports needs_reconnect for a link made with only the reminders scope', async () => {
    select.mockResolvedValue({ slackSettings: { ...linkedSettings, slackUserScopes: ['reminders:write'] } });
    devFind.mockResolvedValue({ name: 'Acme' });
    const res = await get();
    expect(res._getJSONData()).toEqual({ status: 'needs_reconnect', workspaceName: 'Acme', toolCount: 0 });
  });

  it('reports needs_reconnect for a legacy link with no team id', async () => {
    select.mockResolvedValue({ slackSettings: { ...linkedSettings, slackTeamId: undefined } });
    const res = await get();
    expect(res._getJSONData()).toEqual({ status: 'needs_reconnect', workspaceName: null, toolCount: 0 });
  });

  it('reports workspace_not_installed when the team has no active install', async () => {
    select.mockResolvedValue({ slackSettings: linkedSettings });
    const res = await get();
    expect(res._getJSONData()).toEqual({ status: 'workspace_not_installed', workspaceName: null, toolCount: 0 });
  });
});
