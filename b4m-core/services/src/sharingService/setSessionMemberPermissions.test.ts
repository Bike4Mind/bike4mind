import { describe, it, expect, vi } from 'vitest';
import { setSessionMemberPermissions } from './setSessionMemberPermissions';

const ownerId = 'owner';
const memberId = 'member';
const sessionId = 'session-1';

type Row = { userId: string; permissions: string[]; projectId?: string; sessionId?: string };

const setup = ({
  rows = [{ userId: memberId, permissions: ['read'] }] as Row[],
  files = [] as { id: string; userId: string; users: Row[] }[],
  organizationId,
}: { rows?: Row[]; files?: { id: string; userId: string; users: Row[] }[]; organizationId?: string } = {}) => {
  const session = {
    id: sessionId,
    userId: ownerId,
    knowledgeIds: files.map(file => file.id),
    users: rows,
    organizationId,
    __v: 3,
  };
  const adapters = {
    db: {
      sessions: { findById: vi.fn(async () => session), updateGuarded: vi.fn() },
      fabFiles: {
        findAllByIds: vi.fn(async () => files),
        findSharingGrantFilesBySession: vi.fn(async () => []),
        updateGuarded: vi.fn(),
      },
      users: { findById: vi.fn(async (id: string) => ({ id, groups: [] })) },
      organizations: { findById: vi.fn(async () => null) },
    },
    // any: the mocks implement only the repository methods this service calls
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  const run = (permissions: string[], caller = ownerId, userId = memberId) =>
    setSessionMemberPermissions(caller, { id: sessionId, userId, permissions: permissions as never }, adapters);
  return { session, adapters, run };
};

describe('sharingService - setSessionMemberPermissions', () => {
  it('replaces the permissions on the member direct share with a version-guarded write', async () => {
    const { session, adapters, run } = setup();

    await run(['read', 'update']);

    expect(session.users).toEqual([{ userId: memberId, permissions: ['read', 'update'] }]);
    expect(adapters.db.sessions.updateGuarded).toHaveBeenCalledWith(
      { id: sessionId, users: session.users, __v: 3 },
      { includeDeleted: true }
    );
  });

  it('narrows a member back to read', async () => {
    const { session, run } = setup({ rows: [{ userId: memberId, permissions: ['read', 'update'] }] });

    await run(['read']);

    expect(session.users[0].permissions).toEqual(['read']);
  });

  it('writes nothing when the permissions already match', async () => {
    const { adapters, run } = setup({ rows: [{ userId: memberId, permissions: ['update', 'read'] }] });

    await run(['read', 'update']);

    expect(adapters.db.sessions.updateGuarded).not.toHaveBeenCalled();
  });

  it('reports the session as missing to anyone but its owner', async () => {
    const { adapters, run } = setup();

    await expect(run(['read', 'update'], memberId)).rejects.toThrow('sessions not found');
    await expect(run(['read', 'update'], 'stranger')).rejects.toThrow('sessions not found');
    expect(adapters.db.sessions.updateGuarded).not.toHaveBeenCalled();
  });

  it('rejects a set without read', async () => {
    const { run } = setup();

    await expect(run(['update'])).rejects.toThrow('A member keeps read access');
  });

  it('rejects a user with no direct share and leaves a project grant alone', async () => {
    const { session, adapters, run } = setup({
      rows: [{ userId: memberId, permissions: ['read'], projectId: 'project-1' }],
    });

    await expect(run(['read', 'update'])).rejects.toThrow('User not found in document');
    expect(session.users[0].permissions).toEqual(['read']);
    expect(adapters.db.sessions.updateGuarded).not.toHaveBeenCalled();
  });

  it('changes only the direct row when the member also holds a project grant', async () => {
    const { session, run } = setup({
      rows: [
        { userId: memberId, permissions: ['read'], projectId: 'project-1' },
        { userId: memberId, permissions: ['read'] },
        { userId: 'someone-else', permissions: ['read'] },
      ],
    });

    await run(['read', 'update']);

    expect(session.users.map(row => row.permissions)).toEqual([['read'], ['read', 'update'], ['read']]);
  });

  it('checks the content organization policy before widening, not before narrowing', async () => {
    const widening = setup({ organizationId: 'org-1' });
    await expect(widening.run(['read', 'update'])).rejects.toThrow('The content organization is unavailable.');
    expect(widening.adapters.db.sessions.updateGuarded).not.toHaveBeenCalled();

    const narrowing = setup({ organizationId: 'org-1', rows: [{ userId: memberId, permissions: ['read', 'update'] }] });
    await narrowing.run(['read']);
    expect(narrowing.adapters.db.organizations.findById).not.toHaveBeenCalled();
  });

  describe('knowledge files', () => {
    const tagged = (permissions: string[]): Row => ({ userId: memberId, permissions, sessionId });

    it('widens the row this session put on a file the owner can re-share', async () => {
      const file = { id: 'file-1', userId: ownerId, users: [tagged(['read'])] };
      const { adapters, run } = setup({ files: [file] });

      await run(['read', 'update']);

      expect(file.users[0].permissions).toEqual(['read', 'update']);
      expect(adapters.db.fabFiles.updateGuarded).toHaveBeenCalledTimes(1);
    });

    it('does not widen a row on a file the owner cannot re-share', async () => {
      const file = { id: 'file-1', userId: 'stranger', users: [tagged(['read'])] };
      const { adapters, run } = setup({ files: [file] });

      await run(['read', 'update']);

      expect(file.users[0].permissions).toEqual(['read']);
      expect(adapters.db.fabFiles.updateGuarded).not.toHaveBeenCalled();
    });

    it('narrows the row whoever owns the file', async () => {
      const file = { id: 'file-1', userId: 'stranger', users: [tagged(['read', 'update'])] };
      const { run } = setup({ rows: [{ userId: memberId, permissions: ['read', 'update'] }], files: [file] });

      await run(['read']);

      expect(file.users[0].permissions).toEqual(['read']);
    });

    it('leaves rows from another source or for another user untouched', async () => {
      const file = {
        id: 'file-1',
        userId: ownerId,
        users: [
          { userId: memberId, permissions: ['read'] },
          { userId: memberId, permissions: ['read'], sessionId: 'another-session' },
          { userId: 'someone-else', permissions: ['read'], sessionId },
        ],
      };
      const { adapters, run } = setup({ files: [file] });

      await run(['read', 'update']);

      expect(file.users.map(row => row.permissions)).toEqual([['read'], ['read'], ['read']]);
      expect(adapters.db.fabFiles.updateGuarded).not.toHaveBeenCalled();
    });
  });
});
