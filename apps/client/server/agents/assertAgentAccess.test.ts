import { describe, expect, it } from 'vitest';
import { attachOrgApiKeyReach, attachSpaceReach } from '@bike4mind/common';
import { ForbiddenError, NotFoundError } from '@bike4mind/utils';
import { assertAgentAccess } from './assertAgentAccess';

const agent = {
  userId: 'owner',
  users: [{ userId: 'viewer', permissions: ['read'] }],
  groups: [
    { groupId: 'g-read', permissions: ['read'] },
    { groupId: 'g-write', permissions: ['write'] },
  ],
};

const caller = (id: string, groups: string[] = []) => ({ id, groups });

function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('assertAgentAccess', () => {
  it('throws NotFoundError for a missing agent', () => {
    expect(() => assertAgentAccess(null, caller('owner'), 'view')).toThrow(NotFoundError);
    expect(() => assertAgentAccess(undefined, caller('owner'), 'own')).toThrow(NotFoundError);
  });

  it.each(['view', 'own'] as const)(
    'hides an existing agent from a stranger (%s) behind the same error as a missing one',
    access => {
      const missing = thrownBy(() => assertAgentAccess(null, caller('stranger'), access));
      const stranger = thrownBy(() => assertAgentAccess(agent, caller('stranger'), access));

      expect(stranger).toBeInstanceOf(NotFoundError);
      expect((stranger as Error).message).toBe((missing as Error).message);
    }
  );

  it('lets a shared viewer view but not own', () => {
    expect(() => assertAgentAccess(agent, caller('viewer'), 'view')).not.toThrow();
    expect(() => assertAgentAccess(agent, caller('viewer'), 'own')).toThrow(ForbiddenError);
  });

  it('lets a member of a group the agent is shared with view but not own', () => {
    expect(() => assertAgentAccess(agent, caller('member', ['g-read']), 'view')).not.toThrow();
    expect(() => assertAgentAccess(agent, caller('member', ['g-read']), 'own')).toThrow(ForbiddenError);
  });

  it('treats a write row as read, matching sharedReadArms', () => {
    expect(() => assertAgentAccess(agent, caller('member', ['g-write']), 'view')).not.toThrow();
  });

  it('honors the groups an org API key grants on the caller', () => {
    const keyCaller = attachOrgApiKeyReach(caller('key-user'), {
      organizationId: 'org',
      readGroupIds: ['g-read'],
      dataLakeOrgIds: [],
    });
    expect(() => assertAgentAccess(agent, keyCaller, 'view')).not.toThrow();
  });

  it('hides the agent from a caller in an unrelated group', () => {
    expect(() => assertAgentAccess(agent, caller('member', ['g-other']), 'view')).toThrow(NotFoundError);
  });

  it('ignores a user or group row that does not grant read', () => {
    const noRead = {
      userId: 'owner',
      users: [{ userId: 'viewer', permissions: ['update'] }],
      groups: [{ groupId: 'g-update', permissions: ['update'] }, { groupId: 'g-none' }],
    };
    expect(() => assertAgentAccess(noRead, caller('viewer'), 'view')).toThrow(NotFoundError);
    expect(() => assertAgentAccess(noRead, caller('member', ['g-update', 'g-none']), 'view')).toThrow(NotFoundError);
  });

  it('uses the caller-provided message for the shared-viewer 403', () => {
    expect(() => assertAgentAccess(agent, caller('viewer'), 'own', 'nope')).toThrow('nope');
  });

  it('lets the owner do both', () => {
    expect(() => assertAgentAccess(agent, caller('owner'), 'view')).not.toThrow();
    expect(() => assertAgentAccess(agent, caller('owner'), 'own')).not.toThrow();
  });

  it('treats an ownerless agent with no shares as hidden', () => {
    expect(() => assertAgentAccess({ userId: undefined }, caller('stranger'), 'view')).toThrow(NotFoundError);
  });

  describe('Space shares', () => {
    const spaceAgent = { userId: 'owner', spaces: [{ spaceId: 's1', permissions: ['read'] }] };
    const withReach = (id: string, spaceIds: string[], organizationIds: string[] = []) =>
      attachSpaceReach(caller(id), { spaceIds, organizationIds });

    it('lets a member of the Space view but not own', () => {
      expect(() => assertAgentAccess(spaceAgent, withReach('member', ['s1']), 'view')).not.toThrow();
      expect(() => assertAgentAccess(spaceAgent, withReach('member', ['s1']), 'own')).toThrow(ForbiddenError);
    });

    it('refuses a caller with no attached reach, or reach to a different Space', () => {
      expect(() => assertAgentAccess(spaceAgent, caller('member'), 'view')).toThrow(NotFoundError);
      expect(() => assertAgentAccess(spaceAgent, withReach('member', ['s2']), 'view')).toThrow(NotFoundError);
    });

    it('counts an org agent share only for a caller inside that org', () => {
      const orgAgent = { ...spaceAgent, organizationId: 'org-1' };
      expect(() => assertAgentAccess(orgAgent, withReach('member', ['s1'], ['org-2']), 'view')).toThrow(NotFoundError);
      expect(() => assertAgentAccess(orgAgent, withReach('member', ['s1'], ['org-1']), 'view')).not.toThrow();
    });
  });
});
