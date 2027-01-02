import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SLACK_USER_SCOPES } from '@bike4mind/common/slack/userLink';

const { select, findSystem, findOrg } = vi.hoisted(() => ({ select: vi.fn(), findSystem: vi.fn(), findOrg: vi.fn() }));
vi.mock('@bike4mind/database/auth', () => ({ User: { findById: () => ({ select }) } }));
vi.mock('@bike4mind/database/infra', () => ({
  slackDevWorkspaceRepository: { findBySlackTeamId: findSystem },
  orgSlackWorkspaceRepository: { findBySlackTeamId: findOrg },
}));

const { loadSlackUserLink } = await import('./slackUserLink');

const settings = {
  slackUserId: 'U1',
  slackTeamId: 'T1',
  slackUserScopes: [...SLACK_USER_SCOPES],
  slackUserToken: 'sealed',
};

beforeEach(() => {
  select.mockResolvedValue({ slackSettings: settings });
  findSystem.mockResolvedValue(null);
  findOrg.mockResolvedValue(null);
});

describe('loadSlackUserLink', () => {
  it.each([
    ['system', 'own', () => findSystem.mockResolvedValue({ name: 'Acme', slackAppId: 'A1' })],
    ['organization', 'other', () => findOrg.mockResolvedValue({ slackTeamName: 'Acme', slackAppId: 'A1' })],
  ])('names the app and workspace of a connected link (%s install)', async (_kind, appHome, install) => {
    install();
    expect(await loadSlackUserLink('u1')).toEqual({
      status: 'connected',
      workspaceName: 'Acme',
      encryptedUserToken: 'sealed',
      installation: { slackAppId: 'A1', slackTeamId: 'T1', appHome },
      workspaceDomain: null,
      displayName: null,
      linkedAt: null,
    });
  });

  it("prefers the workspace's own app when an organization connected the same workspace", async () => {
    findSystem.mockResolvedValue({ name: 'Acme', slackAppId: 'A1' });
    findOrg.mockResolvedValue({ slackTeamName: 'Acme', slackAppId: 'A2' });
    expect((await loadSlackUserLink('u1')).installation).toEqual({
      slackAppId: 'A1',
      slackTeamId: 'T1',
      appHome: 'own',
    });
  });

  it('gives no token or installation unless connected', async () => {
    findOrg.mockResolvedValue({ slackTeamName: 'Acme', slackAppId: 'A1' });
    select.mockResolvedValue({ slackSettings: { ...settings, slackUserScopes: [] } });
    expect(await loadSlackUserLink('u1')).toMatchObject({
      status: 'needs_reconnect',
      encryptedUserToken: null,
      installation: null,
    });
  });
});
