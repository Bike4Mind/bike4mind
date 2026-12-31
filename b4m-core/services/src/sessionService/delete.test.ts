import { describe, it, expect, beforeEach, afterEach, vi, Mock } from 'vitest';
import { deleteSession } from './delete';
import {
  createMockSessionRepository,
  createMockProjectRepository,
  createMockFabFileRepository,
  createMockSessionAgentConfigRepository,
  createMockUserRepository,
  createMockOrganizationRepository,
} from '../__tests__/utils/testUtils';
import {
  IFabFileRepository,
  IProjectRepository,
  ISessionRepository,
  ISessionAgentConfigRepository,
  IUserRepository,
  STORAGE_CHARGE_STAMP_CUTOFF,
} from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/utils';

describe('sessionService - delete', () => {
  const ownerId = 'owner-123';
  const otherUserId = 'other-456';
  const sessionId = 'session-001';

  let mockSessionRepo: ISessionRepository;
  let mockProjectRepo: IProjectRepository;
  let mockFabFileRepo: IFabFileRepository;
  let mockSessionAgentConfigRepo: ISessionAgentConfigRepository;
  let mockUserRepo: IUserRepository;
  let adapters: {
    db: {
      sessions: ISessionRepository;
      projects: IProjectRepository;
      fabFiles: IFabFileRepository;
      users: IUserRepository;
      sessionAgentConfigs: ISessionAgentConfigRepository;
    };
  };

  beforeEach(() => {
    mockSessionRepo = createMockSessionRepository();
    mockProjectRepo = createMockProjectRepository();
    mockFabFileRepo = createMockFabFileRepository();
    mockSessionAgentConfigRepo = createMockSessionAgentConfigRepository();
    mockUserRepo = createMockUserRepository();
    // The cascade now also reaches session.knowledgeIds, since a grant this session minted can sit
    // on a file uploaded somewhere else entirely.
    (mockFabFileRepo.findAllByIds as Mock).mockResolvedValue([]);
    (mockFabFileRepo.findToolGeneratedBySessionId as Mock).mockResolvedValue([]);
    adapters = {
      db: {
        sessions: mockSessionRepo,
        projects: mockProjectRepo,
        fabFiles: mockFabFileRepo,
        users: mockUserRepo,
        sessionAgentConfigs: mockSessionAgentConfigRepo,
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tombstones the session with only { id, deletedAt }', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const session = { id: sessionId, userId: ownerId, name: 'kept off the write', deletedAt: null };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockSessionRepo.update).toHaveBeenCalledTimes(1);
    expect((mockSessionRepo.update as Mock).mock.calls[0][0]).toStrictEqual({
      id: sessionId,
      deletedAt: new Date('2026-01-01T00:00:00Z'),
    });
  });

  it('throws NotFoundError when the session does not exist for this user', async () => {
    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(null);

    await expect(deleteSession(ownerId, { id: sessionId }, adapters)).rejects.toThrow(NotFoundError);
    expect(mockFabFileRepo.deleteManyInIds).not.toHaveBeenCalled();
  });

  it('deletes a file the session owner actually owns', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const ownedFile = {
      id: 'file-owned',
      userId: ownerId,
      fileSize: 100,
      storageChargedAt: new Date('2026-10-10T00:00:00Z'),
      users: [],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([ownedFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith(['file-owned']);
    expect(mockFabFileRepo.updateGuarded).not.toHaveBeenCalled();
  });

  it("keeps the files an in-chat tool generated, revoking only this session's grants on them", async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const generated = {
      id: 'file-generated',
      userId: ownerId,
      fileSize: 10,
      users: [
        { userId: 'third-party', permissions: ['read'], sessionId },
        { userId: 'third-party', permissions: ['read'] },
      ],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockFabFileRepo.findToolGeneratedBySessionId as Mock).mockResolvedValue([generated]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.findToolGeneratedBySessionId).toHaveBeenCalledWith(sessionId);
    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith([]);
    expect(mockUserRepo.incrementCurrentStorage).not.toHaveBeenCalled();
    expect(mockFabFileRepo.updateGuarded).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'file-generated',
        users: [{ userId: 'third-party', permissions: ['read'] }],
      }),
      { includeDeleted: true }
    );
  });

  // Otherwise the owner's storage stays counted for files that no longer exist until an admin
  // recalculates it.
  it('debits the owner storage for each owned file deleted', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const ownedFiles = [
      {
        id: 'file-owned-1',
        userId: ownerId,
        fileSize: 100,
        storageChargedAt: new Date('2026-10-10T00:00:00Z'),
        users: [],
      },
      {
        id: 'file-owned-2',
        userId: ownerId,
        fileSize: 50,
        storageChargedAt: new Date('2026-10-10T00:00:00Z'),
        users: [],
      },
    ];

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue(ownedFiles);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockUserRepo.incrementCurrentStorage).toHaveBeenCalledTimes(1);
    expect(mockUserRepo.incrementCurrentStorage).toHaveBeenCalledWith(ownerId, -150);
  });

  it('debits an org-owned file to the organization and the rest to the user', async () => {
    const mockOrgRepo = createMockOrganizationRepository();
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const charged = new Date('2026-10-10T00:00:00Z');
    const ownedFiles = [
      { id: 'file-personal', userId: ownerId, fileSize: 100, storageChargedAt: charged, users: [] },
      { id: 'file-org', userId: ownerId, organizationId: 'org1', fileSize: 40, storageChargedAt: charged, users: [] },
    ];

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue(ownedFiles);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, { db: { ...adapters.db, organizations: mockOrgRepo } } as any); // any: partial adapter bag

    expect(mockOrgRepo.incrementCurrentStorage).toHaveBeenCalledTimes(1);
    expect(mockOrgRepo.incrementCurrentStorage).toHaveBeenCalledWith('org1', -40);
    expect(mockUserRepo.incrementCurrentStorage).toHaveBeenCalledTimes(1);
    expect(mockUserRepo.incrementCurrentStorage).toHaveBeenCalledWith(ownerId, -100);
  });

  it('does not debit storage for owned files that were never charged', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const pending = { id: 'file-pending', userId: ownerId, fileSize: 100, status: 'pending', users: [] };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([pending]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith(['file-pending']);
    expect(mockUserRepo.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  // A `complete` row from before the stamping release was charged by the upload event; a stamp-only
  // rule would silently drop these refunds.
  it('debits storage for a legacy pre-stamp complete row', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const legacy = {
      id: 'file-legacy',
      userId: ownerId,
      fileSize: 100,
      status: 'complete',
      createdAt: new Date(STORAGE_CHARGE_STAMP_CUTOFF.getTime() - 1000),
      users: [],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([legacy]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockUserRepo.incrementCurrentStorage).toHaveBeenCalledWith(ownerId, -100);
  });

  it('does not debit storage for a post-stamp complete row that was never charged', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const uncharged = {
      id: 'file-uncharged',
      userId: ownerId,
      fileSize: 100,
      status: 'complete',
      createdAt: new Date(STORAGE_CHARGE_STAMP_CUTOFF.getTime() + 1000),
      users: [],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([uncharged]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith(['file-uncharged']);
    expect(mockUserRepo.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  it('does not debit storage when the session has no owned files', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockUserRepo.incrementCurrentStorage).not.toHaveBeenCalled();
  });

  // Best-effort: a quota-accounting hiccup must not fail a delete that already tombstoned the
  // files - the admin recalculate-storage endpoint is the backstop for the drift.
  it('still completes the delete when the storage debit fails', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const ownedFile = {
      id: 'file-owned',
      userId: ownerId,
      fileSize: 100,
      storageChargedAt: new Date('2026-10-10T00:00:00Z'),
      users: [],
    };
    const logger = { warn: vi.fn() };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([ownedFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);
    (mockUserRepo.incrementCurrentStorage as Mock).mockRejectedValue(new Error('storage write failed'));

    await expect(deleteSession(ownerId, { id: sessionId }, { ...adapters, logger })).resolves.toBeNull();

    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith(['file-owned']);
    expect(mockSessionAgentConfigRepo.deleteBySessionId).toHaveBeenCalledWith(sessionId);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  // Otherwise an enabled row survives its session forever - the worker's own deletedAt guard
  // stops it firing, but the cron's eligibility scan re-checks it on every pass with nothing
  // left to stop clearing it.
  it('deletes the session-agent-configs for a deleted session', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockSessionAgentConfigRepo.deleteBySessionId).toHaveBeenCalledWith(sessionId);
  });

  // sessionAgentConfigs is optional on the published adapters shape (a patch-released signature,
  // re-exported as @bike4mind/services) so an existing caller built against the pre-cleanup shape
  // keeps compiling and running - the cleanup is just skipped for that caller.
  it('completes without sessionAgentConfigs on the adapters', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const { sessionAgentConfigs: _omitted, ...dbWithoutConfigs } = adapters.db;

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await expect(deleteSession(ownerId, { id: sessionId }, { db: dbWithoutConfigs })).resolves.not.toThrow();

    expect(mockSessionAgentConfigRepo.deleteBySessionId).not.toHaveBeenCalled();
  });

  // A grant row records its source. Deleting a session may drop only the rows tagged with that
  // session; a projectId-tagged row is governed by its project and an untagged row is a direct
  // share nobody here has any say over. Matches sharingService/revoke.ts's cascade.
  it('drops only the rows tagged with this session, whoever holds them', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const sharedInFile = {
      id: 'file-shared-in',
      userId: otherUserId,
      users: [
        { userId: ownerId, permissions: ['read'], projectId: 'project-a' },
        { userId: ownerId, permissions: ['read'], sessionId },
        { userId: 'third-party', permissions: ['read'], sessionId },
        { userId: 'third-party', permissions: ['read'] },
      ],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([sharedInFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.updateGuarded).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'file-shared-in',
        users: [
          { userId: ownerId, permissions: ['read'], projectId: 'project-a' },
          { userId: 'third-party', permissions: ['read'] },
        ],
      }),
      { includeDeleted: true }
    );
  });

  // The destruction the sessionId tag exists to stop. pushShareable merged a direct share and a
  // session-derived grant into one untagged row while they shared a key, so deleting the session
  // took the direct share with it - a grant the file's owner made and the session owner had no
  // authority over. Separate rows now, and only the tagged one goes.
  it('leaves a direct share intact when the same user also holds a session-derived grant', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const carolsDirectShare = { userId: 'carol', permissions: ['read'] };
    const sharedInFile = {
      id: 'file-shared-in',
      userId: otherUserId,
      users: [carolsDirectShare, { userId: 'carol', permissions: ['read'], sessionId }],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([sharedInFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.updateGuarded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'file-shared-in', users: [carolsDirectShare] }),
      { includeDeleted: true }
    );
  });

  // The guarded write can conflict and abort the whole delete, which is not a trade worth making
  // for a document that is deleted three lines later anyway. `deleteManyInIds` is the plugin's
  // tombstone path, not a hard delete, so the skipped rows survive on the tombstone - see the
  // comment at the skip in sessionService/delete.ts for why no read path reaches them.
  it('does not take a guarded grant write on a file it is about to delete', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const ownedFile = {
      id: 'file-owned',
      userId: ownerId,
      users: [{ userId: 'carol', permissions: ['read'], sessionId }],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([ownedFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.updateGuarded).not.toHaveBeenCalled();
    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith(['file-owned']);
  });

  // knowledgeIds, not just files uploaded into the session: accept.ts propagates onto whatever the
  // session attaches, which can be a file that lives somewhere else entirely.
  it('reaches a grant it minted on a knowledge file uploaded outside this session', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null, knowledgeIds: ['file-elsewhere'] };
    const knowledgeFile = {
      id: 'file-elsewhere',
      userId: otherUserId,
      users: [{ userId: 'carol', permissions: ['read'], sessionId }],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockFabFileRepo.findAllByIds as Mock).mockResolvedValue([knowledgeFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.updateGuarded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'file-elsewhere', users: [] }),
      { includeDeleted: true }
    );
  });

  it('reaches a grant it minted on a file detached from the session before the delete', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null, knowledgeIds: [] };
    const detachedFile = {
      id: 'file-detached',
      userId: otherUserId,
      users: [
        { userId: 'carol', permissions: ['read', 'update'], sessionId },
        { userId: 'carol', permissions: ['read'] },
      ],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([]);
    (mockFabFileRepo.findSharingGrantFilesBySession as Mock).mockResolvedValue([detachedFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    expect(mockFabFileRepo.updateGuarded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'file-detached', users: [{ userId: 'carol', permissions: ['read'] }] }),
      { includeDeleted: true }
    );
  });

  // softDeletePlugin puts `deletedAt: null` on every findOne and findByIdAndUserId is a bare
  // findOne, so a session tombstoned before the cascade is unreachable on a retry: the guard at
  // the top throws and any grant the loop had not reached stays live with nothing left to clear
  // it. Nothing here is transactional, so the ordering IS the recovery story.
  it('does not tombstone the session when the grant cascade fails', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const sharedInFile = {
      id: 'file-shared-in',
      userId: otherUserId,
      users: [{ userId: ownerId, permissions: ['read'], sessionId }],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([sharedInFile]);
    (mockFabFileRepo.updateGuarded as Mock).mockRejectedValue(new Error('write failed'));

    await expect(deleteSession(ownerId, { id: sessionId }, adapters)).rejects.toThrow('write failed');

    expect(mockSessionRepo.update).not.toHaveBeenCalled();
    expect(session.deletedAt).toBeNull();
    expect(mockFabFileRepo.deleteManyInIds).not.toHaveBeenCalled();
    expect(mockSessionAgentConfigRepo.deleteBySessionId).not.toHaveBeenCalled();
  });

  it('does not delete a file attached to the session but owned by someone else', async () => {
    const session = { id: sessionId, userId: ownerId, deletedAt: null };
    const sharedInFile = {
      id: 'file-shared-in',
      userId: otherUserId,
      users: [{ userId: ownerId, permissions: ['read'], sessionId }],
    };

    (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
    (mockFabFileRepo.find as Mock).mockResolvedValue([sharedInFile]);
    (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);

    await deleteSession(ownerId, { id: sessionId }, adapters);

    // The other user's file must never be deleted...
    expect(mockFabFileRepo.deleteManyInIds).toHaveBeenCalledWith([]);
    // ...only the grant this session minted on it is dropped.
    expect(mockFabFileRepo.updateGuarded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'file-shared-in', users: [] }),
      { includeDeleted: true }
    );
  });

  describe('onAccessRemoved with Space shares', () => {
    const arrange = (spaces: Record<string, unknown>) => {
      const session = {
        id: sessionId,
        userId: ownerId,
        deletedAt: null,
        users: [],
        spaces: [{ spaceId: 'space-live' }, { spaceId: 'space-gone' }],
      };
      (mockSessionRepo.findByIdAndUserId as Mock).mockResolvedValue(session);
      (mockFabFileRepo.find as Mock).mockResolvedValue([]);
      (mockSessionRepo.findRecentlyUpdatedByUserId as Mock).mockResolvedValue(null);
      const findLiveById = vi.fn(async (id: string) => spaces[id] ?? null);
      return { findLiveById, onAccessRemoved: vi.fn() };
    };
    const live = { ownerUserId: 'space-owner', members: [{ userId: 'm1' }, { userId: ownerId }] };

    it('reports the owner and members of each live Space the notebook was shared with', async () => {
      const { findLiveById, onAccessRemoved } = arrange({ 'space-live': live });
      await deleteSession(ownerId, { id: sessionId }, {
        db: { ...adapters.db, spaces: { findLiveById } },
        onAccessRemoved,
      } as never);
      expect(findLiveById).toHaveBeenCalledWith('space-live');
      expect(findLiveById).toHaveBeenCalledWith('space-gone');
      expect(onAccessRemoved).toHaveBeenCalledTimes(1);
      expect([...onAccessRemoved.mock.calls[0][0]].sort()).toEqual([ownerId, 'm1', 'space-owner'].sort());
    });

    it('still reports the owner when no Space repository is wired', async () => {
      const { onAccessRemoved } = arrange({ 'space-live': live });
      await deleteSession(ownerId, { id: sessionId }, { db: adapters.db, onAccessRemoved } as never);
      expect(onAccessRemoved).toHaveBeenCalledWith([ownerId]);
    });
  });
});
