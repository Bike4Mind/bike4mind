import { describe, expect, it } from 'vitest';
import { getControlledScopes } from '../slackManifestTemplate';
import {
  SLACK_USER_SCOPES,
  getMissingSlackUserScopes,
  resolveSlackConnectionStatus,
  type SlackUserLinkState,
} from './userLink';

const fullyLinked: SlackUserLinkState = {
  slackUserId: 'U123',
  slackTeamId: 'T123',
  hasUserToken: true,
  grantedScopes: [...SLACK_USER_SCOPES],
  workspaceInstalled: true,
};

describe('SLACK_USER_SCOPES', () => {
  it('matches the user scopes in the app manifest', () => {
    expect([...getControlledScopes().user].sort()).toEqual([...SLACK_USER_SCOPES].sort());
  });

  it('covers what the assistant tools call', () => {
    expect(SLACK_USER_SCOPES).toEqual(
      expect.arrayContaining([
        'search:read',
        'channels:history',
        'groups:history',
        'im:history',
        'mpim:history',
        'users:read',
        'chat:write',
        'reminders:write',
      ])
    );
  });
});

describe('getMissingSlackUserScopes', () => {
  it('returns every scope when none were granted', () => {
    expect(getMissingSlackUserScopes(undefined)).toEqual([...SLACK_USER_SCOPES]);
  });

  it('returns only the scopes an older link lacks', () => {
    expect(getMissingSlackUserScopes(['reminders:write', 'search:read'])).toEqual([
      'channels:history',
      'groups:history',
      'im:history',
      'mpim:history',
      'users:read',
      'chat:write',
    ]);
  });

  it('ignores extra granted scopes', () => {
    expect(getMissingSlackUserScopes([...SLACK_USER_SCOPES, 'files:read'])).toEqual([]);
  });
});

describe('resolveSlackConnectionStatus', () => {
  it('is connected with a token, every scope and an installed workspace', () => {
    expect(resolveSlackConnectionStatus(fullyLinked)).toBe('connected');
  });

  it('is not_connected without a linked Slack user', () => {
    expect(resolveSlackConnectionStatus({ ...fullyLinked, slackUserId: undefined })).toBe('not_connected');
  });

  it('is needs_reconnect for a link made before the tool scopes were requested', () => {
    expect(resolveSlackConnectionStatus({ ...fullyLinked, grantedScopes: ['reminders:write'] })).toBe(
      'needs_reconnect'
    );
  });

  it('is needs_reconnect when no user token is stored', () => {
    expect(resolveSlackConnectionStatus({ ...fullyLinked, hasUserToken: false })).toBe('needs_reconnect');
  });

  it('is needs_reconnect for a link with no team id, which a reconnect writes', () => {
    expect(resolveSlackConnectionStatus({ ...fullyLinked, slackTeamId: undefined, workspaceInstalled: false })).toBe(
      'needs_reconnect'
    );
  });

  it('reports a missing workspace install ahead of missing scopes', () => {
    expect(resolveSlackConnectionStatus({ ...fullyLinked, workspaceInstalled: false, grantedScopes: [] })).toBe(
      'workspace_not_installed'
    );
  });
});
