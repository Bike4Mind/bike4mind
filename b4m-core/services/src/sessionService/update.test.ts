import { describe, it, expect, vi, beforeEach, Mock } from 'vitest';

// Mock only `getCachedSignedUrl`; everything else (NotFoundError, secureParameters, etc.)
// stays real so `updateSession`'s validation/lookup logic still runs.
vi.mock('@bike4mind/utils/cachedSignedUrl', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/utils/cachedSignedUrl')>(
    '@bike4mind/utils/cachedSignedUrl'
  );
  return {
    ...actual,
    getCachedSignedUrl: vi.fn().mockResolvedValue('https://signed.example/fake-url'),
  };
});

vi.mock('../projectService', () => ({
  updateShareableFiles: vi.fn().mockResolvedValue(undefined),
}));

import { updateSession } from './update';
import { getCachedSignedUrl } from '@bike4mind/utils/cachedSignedUrl';
import { updateShareableFiles } from '../projectService';
import { IUserDocument } from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/utils';

/** Every id is readable: these suites are not about the added-id access filter. */
const allowAllFiles = vi.fn(async (ids: string[]) => ids.map(id => ({ id })));

// ObjectId-shaped: updateSession drops knowledgeIds that cannot address a row, and the lake
// derivation reads them through `_id: { $in: ... }`.
const LAKE_FILE_ID = '507f1f77bcf86cd799439001';
const PERSONAL_FILE_ID = '507f1f77bcf86cd799439002';

// knowledgeIds address the ObjectId-keyed FabFile._id, and updateSession now drops anything that
// is not 24-hex, so these fixtures carry real ObjectId-shaped ids. The names are what the
// assertions read; the digits themselves are arbitrary.
const F_CLEAN = '000000000000000000000001';
const F_PENDING = '000000000000000000000002';
const F_BLOCKED = '000000000000000000000003';
const F_UNDEFINED_STATUS = '000000000000000000000004';
const F_DOC = '000000000000000000000005';
const F_DOC_UNSET_STATUS = '000000000000000000000006';
const NEW_FILE = '000000000000000000000007';
const KEPT_PRIVATE = '000000000000000000000008';
const FILE_A = '000000000000000000000009';
const FILE_B = '00000000000000000000000a';
const OTHERS_FILE = '00000000000000000000000b';

describe('updateSession — signed-URL cache pre-warm gate', () => {
  const user = { id: 'user-1' } as IUserDocument;

  const makeAdapters = (files: Array<Record<string, unknown>>) => ({
    db: {
      sessions: {
        shareable: {
          findUpdateAccessById: vi.fn().mockResolvedValue({
            id: 'session-1',
            knowledgeIds: [],
            artifactIds: [],
            tags: [],
            name: 'Session',
          }),
        },
        updateWithUpdateAccess: vi.fn((_user: unknown, data: unknown) => Promise.resolve(data)),
      },
      projects: {
        // Empty so the per-project `updateShareableFiles` loop is a no-op; this test only
        // exercises the cache pre-warm step above it.
        findAllBySessionId: vi.fn().mockResolvedValue([]),
      },
      fabFiles: {
        findAccessibleInIds: allowAllFiles,
        findAllByIds: vi.fn().mockResolvedValue(files),
        shareable: { findAllAccessibleByIds: vi.fn().mockResolvedValue(files) },
      },
      caches: {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised; getCachedSignedUrl is mocked above
    storage: {} as any,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips pre-warming the cache for pending/blocked/not-yet-cleared files but warms clean images and clean non-images', async () => {
    const files = [
      { id: F_CLEAN, filePath: 'path/clean.png', mimeType: 'image/png', moderationStatus: 'clean' },
      { id: F_PENDING, filePath: 'path/pending.png', mimeType: 'image/png', moderationStatus: 'pending' },
      { id: F_BLOCKED, filePath: 'path/blocked.png', mimeType: 'image/png', moderationStatus: 'blocked' },
      { id: F_UNDEFINED_STATUS, filePath: 'path/mid-scan.png', mimeType: 'image/png' },
      { id: F_DOC, filePath: 'path/doc.pdf', mimeType: 'application/pdf', moderationStatus: 'clean' },
      // isImageServeable gates on moderationStatus alone (no mimeType special-case):
      // a non-image with an unset moderationStatus is held exactly like an image, since
      // the declared mimeType is client-controlled and only corrected by the async
      // S3-event scan.
      { id: F_DOC_UNSET_STATUS, filePath: 'path/mid-scan.pdf', mimeType: 'application/pdf' },
    ];
    const adapters = makeAdapters(files);

    await updateSession(
      user,
      {
        id: 'session-1',
        knowledgeIds: [F_CLEAN, F_PENDING, F_BLOCKED, F_UNDEFINED_STATUS, F_DOC, F_DOC_UNSET_STATUS],
      },
      adapters
    );

    const cachedPaths = (getCachedSignedUrl as Mock).mock.calls.map(call => call[0]);
    expect(cachedPaths.sort()).toEqual(['path/clean.png', 'path/doc.pdf']);
  });
});

describe('updateSession - forceKnowledgeRetrieval passthrough', () => {
  const user = { id: 'user-1' } as IUserDocument;

  const makeAdapters = (existing: Record<string, unknown>) => {
    const update = vi.fn((_user: unknown, data: unknown) => Promise.resolve(data));
    return {
      update,
      adapters: {
        db: {
          sessions: {
            shareable: {
              findUpdateAccessById: vi.fn().mockResolvedValue({
                id: 'session-1',
                knowledgeIds: [],
                artifactIds: [],
                tags: [],
                name: 'Session',
                ...existing,
              }),
            },
            updateWithUpdateAccess: update,
          },
          projects: { findAllBySessionId: vi.fn().mockResolvedValue([]) },
          fabFiles: { findAccessibleInIds: allowAllFiles, findAllByIds: vi.fn().mockResolvedValue([]) },
          caches: {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
        } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised here
        storage: {} as any,
      },
    };
  };

  beforeEach(() => vi.clearAllMocks());

  it('re-checks update access at write time as the same user, and 404s instead of returning the stale read', async () => {
    // A share revocation or soft-delete landing between the authorizing read and the write makes
    // the conditional write match nothing. Returning the read-time doc would report success.
    const { update, adapters } = makeAdapters({});
    update.mockResolvedValueOnce(null);
    await expect(updateSession(user, { id: 'session-1', name: 'Renamed' }, adapters)).rejects.toBeInstanceOf(
      NotFoundError
    );
    // Same user as the read, and no opts: global write stays off, matching the read.
    expect(update).toHaveBeenCalledExactlyOnceWith(user, expect.objectContaining({ id: 'session-1', name: 'Renamed' }));
  });

  it('persists forceKnowledgeRetrieval: true onto the session', async () => {
    const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: false });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercising the new schema field before types settle
    await updateSession(user, { id: 'session-1', forceKnowledgeRetrieval: true } as any, adapters);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1]).toMatchObject({ forceKnowledgeRetrieval: true });
  });

  it('persists forceKnowledgeRetrieval: false (toggling off), not the old truthy value', async () => {
    const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercising the new schema field before types settle
    await updateSession(user, { id: 'session-1', forceKnowledgeRetrieval: false } as any, adapters);
    expect(update.mock.calls[0][1]).toMatchObject({ forceKnowledgeRetrieval: false });
  });

  it('leaves forceKnowledgeRetrieval untouched when the field is omitted', async () => {
    const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: true });
    await updateSession(user, { id: 'session-1', name: 'Renamed' }, adapters);
    // Omitted -> not written at all, so the stored value is left untouched (a targeted
    // write, not a round-trip of the whole session).
    const saved = update.mock.calls[0][1];
    expect(saved.name).toBe('Renamed');
    expect(saved).not.toHaveProperty('forceKnowledgeRetrieval');
  });

  it('ignores surface even if a caller passes it (allow-list strips it; sidebar visibility preserved)', async () => {
    const { update, adapters } = makeAdapters({ surface: 'opti', forceKnowledgeRetrieval: false });
    await updateSession(
      user,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately passing a field the allow-list must strip
      { id: 'session-1', surface: 'datalake', forceKnowledgeRetrieval: true } as any,
      adapters
    );
    const saved = update.mock.calls[0][1];
    expect(saved.forceKnowledgeRetrieval).toBe(true);
    // surface is stripped by the allow-list AND never round-tripped, so it is absent from
    // the targeted write and the stored 'opti' is left untouched.
    expect(saved).not.toHaveProperty('surface');
  });
});

describe('updateSession - project propagation opt-out', () => {
  const user = { id: 'user-1' } as IUserDocument;

  const DEFAULT_FILE = {
    id: NEW_FILE,
    // Owned by the caller: attaching to a project needs share or ownership (projectService/attachGate.ts).
    userId: 'user-1',
    filePath: 'p/new.pdf',
    mimeType: 'application/pdf',
    moderationStatus: 'clean',
  };

  const makeAdapters = (
    accessibleFiles: Array<Record<string, unknown>> = [DEFAULT_FILE],
    // What the UNCHECKED lookup would have returned. Deliberately allowed to differ:
    // if these two are mocked identically, removing the ACL check changes nothing and
    // the security test passes without its guard.
    unrestrictedFiles: Array<Record<string, unknown>> = accessibleFiles
  ) => {
    const project = { id: 'project-1', fileIds: ['already-there'] };
    return {
      project,
      adapters: {
        db: {
          sessions: {
            shareable: {
              findUpdateAccessById: vi.fn().mockResolvedValue({
                id: 'session-1',
                knowledgeIds: [],
                artifactIds: [],
                tags: [],
                name: 'Session',
              }),
            },
            updateWithUpdateAccess: vi.fn((_user: unknown, data: unknown) => Promise.resolve(data)),
          },
          projects: {
            findAllBySessionId: vi.fn().mockResolvedValue([project]),
            update: vi.fn(),
          },
          fabFiles: {
            findAccessibleInIds: allowAllFiles,
            findAllByIds: vi.fn().mockResolvedValue(unrestrictedFiles),
            shareable: { findAllAccessibleByIds: vi.fn().mockResolvedValue(accessibleFiles) },
          },
          caches: {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
        } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised; getCachedSignedUrl is mocked above
        storage: {} as any,
      },
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('adds a file the caller can only read to the session but not to its projects', async () => {
    const readOnly = { ...DEFAULT_FILE, userId: 'someone-else', users: [{ userId: 'user-1', permissions: ['read'] }] };
    const { project, adapters } = makeAdapters([readOnly]);

    await updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE] }, adapters);

    expect(adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1].knowledgeIds).toEqual([NEW_FILE]);
    expect(project.fileIds).toEqual(['already-there']);
    expect(adapters.db.projects.update).not.toHaveBeenCalled();
    expect(updateShareableFiles).not.toHaveBeenCalled();
  });

  it('appends the file to containing projects by default, preserving the pre-flag behaviour', async () => {
    const { project, adapters } = makeAdapters();

    await updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE] }, adapters);

    expect(project.fileIds).toEqual(['already-there', NEW_FILE]);
    expect(adapters.db.projects.update).toHaveBeenCalledOnce();
    expect(updateShareableFiles).toHaveBeenCalledOnce();
  });

  it('grants nothing to projects when the gated session write is refused', async () => {
    const { project, adapters } = makeAdapters();
    adapters.db.sessions.updateWithUpdateAccess.mockResolvedValue(null);

    await expect(updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE] }, adapters)).rejects.toThrow(
      'Session not found'
    );

    expect(project.fileIds).toEqual(['already-there']);
    expect(adapters.db.projects.update).not.toHaveBeenCalled();
    expect(updateShareableFiles).not.toHaveBeenCalled();
  });

  it('does NOT touch projects when propagateToProjects is false', async () => {
    // The guard this locks: an upload that lands in notebook context by DEFAULT has
    // consented to this notebook, not to every notebook in the project and not to the
    // project's members. Propagation is append-only, so a wrong propagate is permanent.
    // Deleting the `propagateToProjects !== false` check makes this test fail.
    const { project, adapters } = makeAdapters();

    await updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE], propagateToProjects: false }, adapters);

    expect(project.fileIds).toEqual(['already-there']);
    expect(adapters.db.projects.update).not.toHaveBeenCalled();
    expect(updateShareableFiles).not.toHaveBeenCalled();
    // The session itself still records the file - only the project fan-out is skipped.
    expect(adapters.db.sessions.updateWithUpdateAccess).toHaveBeenCalledOnce();
    expect(adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1].knowledgeIds).toEqual([NEW_FILE]);
  });

  it('propagates only the newly added file, not the whole list', async () => {
    // Regression: propagating the full list let the flag leak across writes. A file
    // added earlier with propagation OFF would be pushed into the project by the next
    // write that had it ON - e.g. promoting one file publishing an unrelated one.
    const { project, adapters } = makeAdapters();
    adapters.db.sessions.shareable.findUpdateAccessById.mockResolvedValue({
      id: 'session-1',
      knowledgeIds: [KEPT_PRIVATE],
      artifactIds: [],
      tags: [],
      name: 'Session',
    });

    await updateSession(user, { id: 'session-1', knowledgeIds: [KEPT_PRIVATE, NEW_FILE] }, adapters);

    expect(project.fileIds).toEqual(['already-there', NEW_FILE]);
    expect(project.fileIds).not.toContain(KEPT_PRIVATE);
  });

  it('does not touch projects when a write only REMOVES files', async () => {
    const { project, adapters } = makeAdapters();
    adapters.db.sessions.shareable.findUpdateAccessById.mockResolvedValue({
      id: 'session-1',
      knowledgeIds: [FILE_A, FILE_B],
      artifactIds: [],
      tags: [],
      name: 'Session',
    });

    await updateSession(user, { id: 'session-1', knowledgeIds: [FILE_A] }, adapters);

    expect(project.fileIds).toEqual(['already-there']);
    expect(adapters.db.projects.update).not.toHaveBeenCalled();
  });

  it('does not share a file the user cannot access', async () => {
    // updateShareableFiles grants every project member read+update on whatever it is
    // handed. Resolving ids without an ACL let a caller PUT someone else's fileId into
    // their own session and hand it to their project. Inaccessible ids are dropped.
    const victimFile = {
      id: OTHERS_FILE,
      filePath: 'p/victim.pdf',
      mimeType: 'application/pdf',
      moderationStatus: 'clean',
    };
    // Accessible: nothing. Unchecked lookup: the victim's file. Dropping the ACL check
    // makes the service see the victim file and share it - which is the failure.
    const { project, adapters } = makeAdapters([], [victimFile]);

    await updateSession(user, { id: 'session-1', knowledgeIds: [OTHERS_FILE] }, adapters);

    expect(project.fileIds).toEqual(['already-there']);
    expect(updateShareableFiles).not.toHaveBeenCalled();
    // The session itself still records it; only the project grant is refused.
    expect(adapters.db.sessions.updateWithUpdateAccess).toHaveBeenCalledOnce();
  });

  it('propagates when propagateToProjects is explicitly true', async () => {
    const { project, adapters } = makeAdapters();

    await updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE], propagateToProjects: true }, adapters);

    expect(project.fileIds).toEqual(['already-there', NEW_FILE]);
    expect(adapters.db.projects.update).toHaveBeenCalledOnce();
  });

  it('skips propagation when knowledgeIds are unchanged, regardless of the flag', async () => {
    const { project, adapters } = makeAdapters();
    adapters.db.sessions.shareable.findUpdateAccessById.mockResolvedValue({
      id: 'session-1',
      knowledgeIds: [NEW_FILE],
      artifactIds: [],
      tags: [],
      name: 'Session',
    });

    await updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE] }, adapters);

    expect(project.fileIds).toEqual(['already-there']);
    expect(adapters.db.projects.update).not.toHaveBeenCalled();
  });

  describe('unusable knowledge ids', () => {
    /**
     * The rename and tag paths PUT the whole session (`{ ...session, name }`), so a legacy entry
     * rides along on a write that has nothing to do with knowledge. Rejecting it would make such a
     * notebook impossible to rename; dropping it heals the row instead.
     */
    it('drops an unusable knowledgeId and still performs the write', async () => {
      const { adapters } = makeAdapters();
      await updateSession(
        user,
        { id: 'session-1', name: 'renamed', knowledgeIds: ['legacy-uuid', NEW_FILE] },
        adapters
      );

      const written = adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1];
      expect(written.knowledgeIds).toEqual([NEW_FILE]);
      expect(written.name).toBe('renamed');
    });

    it('preserves the stored list when the field is absent, rather than filtering it to empty', async () => {
      const { adapters } = makeAdapters();
      await updateSession(user, { id: 'session-1', name: 'renamed' }, adapters);

      // Field absent -> not written at all, so the stored list is left untouched rather
      // than round-tripped. A stronger "unchanged, not cleared" guarantee than before.
      expect(adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1]).not.toHaveProperty('knowledgeIds');
    });
  });
});

/**
 * Attaching a lake file to an already-open notebook is the most ordinary way a user reaches a lake,
 * and it goes through update() - which derived nothing, so the session stayed unscoped and retrieval
 * fell through to every lake the caller could reach. An empty retrievalTags is NOT a narrow scope.
 */
describe('updateSession - lake-scope derivation on attach', () => {
  const user = { id: 'user-1' } as IUserDocument;

  const makeAdapters = (existing: Record<string, unknown>, lakeFiles: Array<Record<string, unknown>>) => {
    const update = vi.fn((_user: unknown, data: unknown) => Promise.resolve(data));
    return {
      update,
      adapters: {
        db: {
          sessions: {
            shareable: {
              findUpdateAccessById: vi.fn().mockResolvedValue({
                id: 'session-1',
                knowledgeIds: [],
                artifactIds: [],
                tags: [],
                name: 'Session',
                ...existing,
              }),
            },
            updateWithUpdateAccess: update,
          },
          projects: { findAllBySessionId: vi.fn().mockResolvedValue([]) },
          fabFiles: {
            findAccessibleInIds: allowAllFiles,
            findAllByIds: vi.fn().mockResolvedValue([]),
            shareable: { findAllAccessibleByIds: vi.fn().mockResolvedValue(lakeFiles) },
          },
          caches: {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape
        } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised here
        storage: {} as any,
      },
    };
  };

  beforeEach(() => vi.clearAllMocks());

  it('derives the lake tag when a lake file is attached to an open session', async () => {
    const { update, adapters } = makeAdapters({}, [{ id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] }]);

    await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID] } as never, adapters as never);

    expect(update.mock.calls[0][1]).toMatchObject({ retrievalTags: ['datalake:acme'] });
  });

  it('derives nothing from a personal file, leaving the notebook unscoped', async () => {
    const { update, adapters } = makeAdapters({}, [{ id: PERSONAL_FILE_ID, tags: [{ name: 'notes' }] }]);

    await updateSession(user, { id: 'session-1', knowledgeIds: [PERSONAL_FILE_ID] } as never, adapters as never);

    expect(update.mock.calls[0][1].retrievalTags).toBeUndefined();
  });

  /**
   * A rename PUTs the whole stored session back (RenameInput sends `{ ...session, name }`), and the
   * stored list can hold a legacy id that updateSession drops. The incoming list therefore differs
   * from the stored one on every such write, so a changed-list guard would derive a scope here and
   * narrow the notebook's retrieval as a side effect of a rename. Keyed on additions instead.
   */
  it('derives nothing when a write only resubmits the stored list minus an unusable id', async () => {
    const { update, adapters } = makeAdapters({ knowledgeIds: ['legacy-uuid-not-an-objectid', LAKE_FILE_ID] }, [
      { id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] },
    ]);

    await updateSession(
      user,
      { id: 'session-1', name: 'Renamed', knowledgeIds: ['legacy-uuid-not-an-objectid', LAKE_FILE_ID] } as never,
      adapters as never
    );

    expect(update.mock.calls[0][1].retrievalTags).toBeUndefined();
    expect(update.mock.calls[0][1].knowledgeIds).toEqual([LAKE_FILE_ID]);
  });

  it('still derives when a lake file is attached beside an unusable id', async () => {
    const { update, adapters } = makeAdapters({ knowledgeIds: ['legacy-uuid-not-an-objectid'] }, [
      { id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] },
    ]);

    await updateSession(
      user,
      { id: 'session-1', knowledgeIds: ['legacy-uuid-not-an-objectid', LAKE_FILE_ID] } as never,
      adapters as never
    );

    expect(update.mock.calls[0][1]).toMatchObject({ retrievalTags: ['datalake:acme'] });
  });

  it('derives nothing for a session whose explicit scope selected no lake', async () => {
    // The empty-but-explicit state: the derivation guard reads the marker, not just the tag list,
    // so attaching a lake file does not silently re-scope a session the user deliberately cleared.
    const { update, adapters } = makeAdapters({ lakeScopeExplicit: true }, [
      { id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] },
    ]);

    await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID] } as never, adapters as never);

    expect(update.mock.calls[0][1].retrievalTags).toBeUndefined();
  });

  it('never overwrites a scope the session already has', async () => {
    const { update, adapters } = makeAdapters({ retrievalTags: ['datalake:chosen'] }, [
      { id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] },
    ]);

    await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID] } as never, adapters as never);

    // Derivation is skipped, so retrievalTags is never in the targeted write - the existing
    // scope is left untouched rather than overwritten (or round-tripped).
    expect(update.mock.calls[0][1]).not.toHaveProperty('retrievalTags');
  });

  /**
   * The caller-set scope (#3042/#3043). The stored pair is what retrieval reads
   * (llm/resolveLakeMemoryScope), and `lakeScopeExplicit` is the ONLY thing separating "grounds
   * on no lake" from "never chose" - so every arm below asserts BOTH halves. Asserting the tags
   * alone would pass against a write that left a stale flag beside them and inverted the meaning
   * of the empty case.
   */
  describe('caller-set lake scope', () => {
    it('writes a named set as an explicit scope', async () => {
      const { update, adapters } = makeAdapters({}, []);

      await updateSession(
        user,
        { id: 'session-1', lakeScope: ['datalake:research', 'datalake:legal'] } as never,
        adapters as never
      );

      expect(update.mock.calls[0][1]).toMatchObject({
        retrievalTags: ['datalake:research', 'datalake:legal'],
        lakeScopeExplicit: true,
      });
    });

    it('writes an empty list as an explicit EMPTY scope, not as "never chose"', async () => {
      const { update, adapters } = makeAdapters({ retrievalTags: ['datalake:old'], lakeScopeExplicit: true }, []);

      await updateSession(user, { id: 'session-1', lakeScope: [] } as never, adapters as never);

      // Without the flag, resolveLakeMemoryScope reads [] as "no scope expressed" and grounds on
      // EVERY entitled lake - the exact opposite of what the caller asked for.
      expect(update.mock.calls[0][1]).toMatchObject({ retrievalTags: [], lakeScopeExplicit: true });
    });

    it('clears the scope on null, so retrieval falls back to every reachable lake', async () => {
      const { update, adapters } = makeAdapters({ retrievalTags: ['datalake:old'], lakeScopeExplicit: true }, []);

      await updateSession(user, { id: 'session-1', lakeScope: null } as never, adapters as never);

      expect(update.mock.calls[0][1]).toMatchObject({ retrievalTags: [], lakeScopeExplicit: false });
    });

    it('leaves the stored scope alone when the field is omitted', async () => {
      const { update, adapters } = makeAdapters({ retrievalTags: ['datalake:old'], lakeScopeExplicit: true }, []);

      await updateSession(user, { id: 'session-1', name: 'renamed' } as never, adapters as never);

      expect(update.mock.calls[0][1]).not.toHaveProperty('retrievalTags');
      expect(update.mock.calls[0][1]).not.toHaveProperty('lakeScopeExplicit');
    });

    /**
     * The regression both PR reviews called out: a rename/tag/attach PUTs the whole cached
     * session back (`{ ...session, name }`), and Mongoose hydrates an unset `retrievalTags` to
     * `[]` - so the echoed request carries `retrievalTags: []` too. Before the request field was
     * renamed to `lakeScope`, `secureParameters` read that echo as a deliberate "ground on no
     * lake" and silently blinded the session's retrieval on every such write. `lakeScope` has no
     * stored counterpart of that name, so the echoed `retrievalTags` is simply dropped.
     */
    it('ignores an echoed retrievalTags from a whole-session PUT (rename/tag/attach)', async () => {
      const { update, adapters } = makeAdapters({}, []);

      await updateSession(
        user,
        // Exactly the shape RenameInput/TagModal/AttachFileButton send: the whole cached session
        // (Mongoose-hydrated `retrievalTags: []`, no `lakeScopeExplicit`) plus one changed field.
        { id: 'session-1', name: 'Renamed', retrievalTags: [] } as never,
        adapters as never
      );

      expect(update.mock.calls[0][1]).not.toHaveProperty('retrievalTags');
      expect(update.mock.calls[0][1]).not.toHaveProperty('lakeScopeExplicit');
    });

    it('lets a caller-set scope win over derivation when one write does both', async () => {
      // The picker persists its selection and the workbench persists its files through the same
      // PUT, so a single write carries both. Keying the derivation guard on the STORED scope
      // alone let the derived tag overwrite the one the user had just chosen.
      const { update, adapters } = makeAdapters({}, [{ id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] }]);

      await updateSession(
        user,
        { id: 'session-1', knowledgeIds: [LAKE_FILE_ID], lakeScope: ['datalake:chosen'] } as never,
        adapters as never
      );

      expect(update.mock.calls[0][1]).toMatchObject({
        retrievalTags: ['datalake:chosen'],
        lakeScopeExplicit: true,
      });
    });

    it('does not derive a scope for a write that clears one while attaching a lake file', async () => {
      // Same collision, opposite intent: clearing must not be undone by the attach in the same
      // write, or "use all my lakes" silently becomes "use the lake that file came from".
      const { update, adapters } = makeAdapters({}, [{ id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] }]);

      await updateSession(
        user,
        { id: 'session-1', knowledgeIds: [LAKE_FILE_ID], lakeScope: null } as never,
        adapters as never
      );

      expect(update.mock.calls[0][1]).toMatchObject({ retrievalTags: [], lakeScopeExplicit: false });
    });

    describe('forced retrieval', () => {
      it('turns forced retrieval on when a lake is picked on a session that never set it', async () => {
        // Matches create: without this the search is left to the model, and a turn that skips it
        // is answered without the lake and nothing tells the user so.
        const { update, adapters } = makeAdapters({}, []);

        await updateSession(user, { id: 'session-1', lakeScope: ['datalake:research'] } as never, adapters as never);

        expect(update.mock.calls[0][1]).toMatchObject({
          retrievalTags: ['datalake:research'],
          lakeScopeExplicit: true,
          forceKnowledgeRetrieval: true,
        });
      });

      it.each([
        ['an empty scope', []],
        ['a cleared scope', null],
      ])('leaves it unset for %s', async (_label, lakeScope) => {
        const { update, adapters } = makeAdapters({}, []);

        await updateSession(user, { id: 'session-1', lakeScope } as never, adapters as never);

        expect(update.mock.calls[0][1]).not.toHaveProperty('forceKnowledgeRetrieval');
      });

      it('leaves a stored false alone, so an existing opt-out survives the pick', async () => {
        // A stored value is the caller's own setting. Flipping it here would reverse an explicit
        // opt-out on the public PUT path, where no picker invariant applies.
        const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: false }, []);

        await updateSession(user, { id: 'session-1', lakeScope: ['datalake:research'] } as never, adapters as never);

        expect(update.mock.calls[0][1]).not.toHaveProperty('forceKnowledgeRetrieval');
      });

      it('leaves a stored true alone when the pick is empty or cleared', async () => {
        for (const lakeScope of [[], null]) {
          const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: true }, []);

          await updateSession(user, { id: 'session-1', lakeScope } as never, adapters as never);

          expect(update.mock.calls[0][1]).not.toHaveProperty('forceKnowledgeRetrieval');
        }
      });

      it('lets an opt-out in the same request win', async () => {
        const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: true }, []);

        await updateSession(
          user,
          { id: 'session-1', lakeScope: ['datalake:research'], forceKnowledgeRetrieval: false } as never,
          adapters as never
        );

        expect(update.mock.calls[0][1]).toMatchObject({ forceKnowledgeRetrieval: false });
      });

      it('lets an explicit on in the same request win over a stored opt-out', async () => {
        const { update, adapters } = makeAdapters({ forceKnowledgeRetrieval: false }, []);

        await updateSession(
          user,
          { id: 'session-1', lakeScope: ['datalake:research'], forceKnowledgeRetrieval: true } as never,
          adapters as never
        );

        expect(update.mock.calls[0][1]).toMatchObject({ forceKnowledgeRetrieval: true });
      });

      it('does not turn it on for a scope derived from an attached file', async () => {
        const { update, adapters } = makeAdapters({}, [{ id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] }]);

        await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID] } as never, adapters as never);

        expect(update.mock.calls[0][1]).toMatchObject({ retrievalTags: ['datalake:acme'] });
        expect(update.mock.calls[0][1]).not.toHaveProperty('forceKnowledgeRetrieval');
      });
    });
  });

  describe('includeLibraryFiles', () => {
    it.each([true, false])('persists %s, so turning the library off sticks', async value => {
      const { update, adapters } = makeAdapters({ retrievalTags: ['datalake:x'], lakeScopeExplicit: true }, []);

      await updateSession(user, { id: 'session-1', includeLibraryFiles: value } as never, adapters as never);

      expect(update.mock.calls[0][1]).toMatchObject({ includeLibraryFiles: value });
    });

    it('leaves the stored value alone when omitted', async () => {
      const { update, adapters } = makeAdapters({ includeLibraryFiles: false }, []);

      await updateSession(user, { id: 'session-1', name: 'renamed' } as never, adapters as never);

      expect(update.mock.calls[0][1]).not.toHaveProperty('includeLibraryFiles');
    });
  });
});

describe('updateSession - added knowledge ids are access-checked', () => {
  const user = { id: 'user-1' } as IUserDocument;
  const project = { id: 'project-1', fileIds: [] as string[] };

  // Resolves only NEW_FILE: OTHERS_FILE is someone else's, KEPT_PRIVATE is already stored (and
  // would not resolve either - a revoked share, say - which is exactly what a rename must survive).
  const makeAdapters = (storedIds: string[]) => {
    const findAccessibleInIds = vi.fn(async (ids: string[]) => ids.filter(id => id === NEW_FILE).map(id => ({ id })));
    return {
      findAccessibleInIds,
      adapters: {
        db: {
          sessions: {
            shareable: {
              findUpdateAccessById: vi.fn().mockResolvedValue({
                id: 'session-1',
                knowledgeIds: storedIds,
                artifactIds: [],
                tags: [],
                name: 'Session',
              }),
            },
            updateWithUpdateAccess: vi.fn((_user: unknown, data: unknown) => Promise.resolve(data)),
          },
          projects: { findAllBySessionId: vi.fn().mockResolvedValue([project]), update: vi.fn() },
          fabFiles: {
            findAccessibleInIds,
            shareable: {
              findAllAccessibleByIds: vi.fn(async (_u: unknown, ids: string[]) =>
                ids.map(id => ({ id, userId: 'user-1' }))
              ),
            },
          },
          caches: {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
        } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised; getCachedSignedUrl is mocked above
        storage: {} as any,
      },
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    project.fileIds = [];
  });

  it('drops a foreign added id and keeps an accessible one', async () => {
    const { adapters } = makeAdapters([]);
    await updateSession(user, { id: 'session-1', knowledgeIds: [OTHERS_FILE, NEW_FILE] }, adapters);

    expect(adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1].knowledgeIds).toEqual([NEW_FILE]);
    expect(adapters.db.fabFiles.shareable.findAllAccessibleByIds).toHaveBeenCalledWith(user, [NEW_FILE]);
    expect(project.fileIds).toEqual([NEW_FILE]);
  });

  it('keeps every stored id on a rename-shaped PUT without re-checking them', async () => {
    const { adapters, findAccessibleInIds } = makeAdapters([KEPT_PRIVATE]);
    await updateSession(user, { id: 'session-1', name: 'Renamed', knowledgeIds: [KEPT_PRIVATE] }, adapters);

    expect(adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1].knowledgeIds).toEqual([KEPT_PRIVATE]);
    expect(findAccessibleInIds).not.toHaveBeenCalled();
  });

  it('checks only the delta when a stored list gains a foreign id', async () => {
    const { adapters, findAccessibleInIds } = makeAdapters([KEPT_PRIVATE]);
    await updateSession(user, { id: 'session-1', knowledgeIds: [KEPT_PRIVATE, OTHERS_FILE] }, adapters);

    expect(findAccessibleInIds.mock.calls[0][0]).toEqual([OTHERS_FILE]);
    expect(adapters.db.sessions.updateWithUpdateAccess.mock.calls[0][1].knowledgeIds).toEqual([KEPT_PRIVATE]);
    expect(adapters.db.projects.update).not.toHaveBeenCalled();
  });
});

describe("updateSession - knowledgeIdsMode 'add'", () => {
  const user = { id: 'user-1' } as IUserDocument;

  // Resolves NEW_FILE and LAKE_FILE_ID only; OTHERS_FILE is someone else's.
  const makeAdapters = (storedIds: string[], lakeFiles: Array<Record<string, unknown>> = []) => {
    const findAccessibleInIds = vi.fn(async (ids: string[]) =>
      ids.filter(id => id === NEW_FILE || id === LAKE_FILE_ID).map(id => ({ id }))
    );
    return {
      adapters: {
        db: {
          sessions: {
            shareable: {
              findUpdateAccessById: vi.fn().mockResolvedValue({
                id: 'session-1',
                knowledgeIds: storedIds,
                artifactIds: [],
                tags: [],
                name: 'Session',
              }),
            },
            updateWithUpdateAccess: vi.fn(),
            addKnowledgeIdsWithUpdateAccess: vi.fn((_user: unknown, data: unknown) => Promise.resolve(data)),
          },
          projects: { findAllBySessionId: vi.fn().mockResolvedValue([]) },
          fabFiles: {
            findAccessibleInIds,
            shareable: { findAllAccessibleByIds: vi.fn().mockResolvedValue(lakeFiles) },
          },
          caches: {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
        } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised; getCachedSignedUrl is mocked above
        storage: {} as any,
      },
    };
  };

  beforeEach(() => vi.clearAllMocks());

  it('adds only the accessible new ids and never writes the stored list back', async () => {
    const { adapters } = makeAdapters([KEPT_PRIVATE]);
    await updateSession(
      user,
      { id: 'session-1', knowledgeIds: [KEPT_PRIVATE, OTHERS_FILE, NEW_FILE], knowledgeIdsMode: 'add' },
      adapters
    );

    const { addKnowledgeIdsWithUpdateAccess, updateWithUpdateAccess } = adapters.db.sessions;
    expect(updateWithUpdateAccess).not.toHaveBeenCalled();
    expect(addKnowledgeIdsWithUpdateAccess).toHaveBeenCalledOnce();
    const [calledUser, data, added] = addKnowledgeIdsWithUpdateAccess.mock.calls[0];
    expect(calledUser).toBe(user);
    expect(data).not.toHaveProperty('knowledgeIds');
    expect(added).toEqual([NEW_FILE]);
  });

  it('derives the lake scope from the stored ids plus the additions', async () => {
    const { adapters } = makeAdapters([KEPT_PRIVATE], [{ id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] }]);
    await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID], knowledgeIdsMode: 'add' }, adapters);

    expect(adapters.db.fabFiles.shareable.findAllAccessibleByIds).toHaveBeenCalledWith(user, [
      KEPT_PRIVATE,
      LAKE_FILE_ID,
    ]);
    expect(adapters.db.sessions.addKnowledgeIdsWithUpdateAccess.mock.calls[0][1]).toMatchObject({
      retrievalTags: ['datalake:acme'],
    });
  });

  it('drops an unusable stored id before the lake derivation casts the list', async () => {
    const { adapters } = makeAdapters(
      ['Legacy-UUID-2019', KEPT_PRIVATE],
      [{ id: LAKE_FILE_ID, tags: [{ name: 'datalake:acme' }] }]
    );
    await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID], knowledgeIdsMode: 'add' }, adapters);

    expect(adapters.db.fabFiles.shareable.findAllAccessibleByIds).toHaveBeenCalledWith(user, [
      KEPT_PRIVATE,
      LAKE_FILE_ID,
    ]);
  });

  it('does not re-add a stored id that differs only in hex case', async () => {
    const { adapters } = makeAdapters([LAKE_FILE_ID.toUpperCase()]);
    await updateSession(user, { id: 'session-1', knowledgeIds: [LAKE_FILE_ID], knowledgeIdsMode: 'add' }, adapters);

    const [, , added] = adapters.db.sessions.addKnowledgeIdsWithUpdateAccess.mock.calls[0];
    expect(added).toEqual([]);
  });

  it('404s when the gated add-only write is refused', async () => {
    const { adapters } = makeAdapters([]);
    adapters.db.sessions.addKnowledgeIdsWithUpdateAccess.mockResolvedValue(null);

    await expect(
      updateSession(user, { id: 'session-1', knowledgeIds: [NEW_FILE], knowledgeIdsMode: 'add' }, adapters)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("updateSession - knowledgeIdsMode 'remove'", () => {
  const user = { id: 'user-1' } as IUserDocument;

  const makeAdapters = (storedIds: string[]) => ({
    db: {
      sessions: {
        shareable: { findUpdateAccessById: vi.fn().mockResolvedValue({ id: 'session-1', knowledgeIds: storedIds }) },
        updateWithUpdateAccess: vi.fn(),
        addKnowledgeIdsWithUpdateAccess: vi.fn(),
        removeKnowledgeIdsWithUpdateAccess: vi.fn((_user: unknown, data: unknown) => Promise.resolve(data)),
      },
      projects: { findAllBySessionId: vi.fn().mockResolvedValue([{ id: 'project-1', fileIds: [] }]) },
      fabFiles: { findAccessibleInIds: allowAllFiles, shareable: { findAllAccessibleByIds: vi.fn() } },
      caches: {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage isn't exercised
    storage: {} as any,
  });

  const removedIds = async (storedIds: string[], knowledgeIds: string[]) => {
    const adapters = makeAdapters(storedIds);
    await updateSession(user, { id: 'session-1', knowledgeIds, knowledgeIdsMode: 'remove' }, adapters);
    const { updateWithUpdateAccess, removeKnowledgeIdsWithUpdateAccess } = adapters.db.sessions;
    expect(updateWithUpdateAccess).not.toHaveBeenCalled();
    expect(removeKnowledgeIdsWithUpdateAccess.mock.calls[0][1]).not.toHaveProperty('knowledgeIds');
    expect(adapters.db.projects.findAllBySessionId).not.toHaveBeenCalled();
    return removeKnowledgeIdsWithUpdateAccess.mock.calls[0][2];
  };

  it('detaches only the named ids and never writes the list back or shares a file', async () => {
    // FILE_B is not in the stored read: an attach still in flight must not turn into an addition.
    expect(await removedIds([KEPT_PRIVATE, FILE_A], [FILE_A, FILE_B])).toEqual([FILE_A, FILE_B]);
  });

  it('also detaches the stored spelling of an id held in the other hex case', async () => {
    expect(await removedIds([LAKE_FILE_ID.toUpperCase()], [LAKE_FILE_ID])).toContain(LAKE_FILE_ID.toUpperCase());
  });

  it('can detach an unusable legacy id', async () => {
    expect(await removedIds(['Legacy-UUID-2019'], ['Legacy-UUID-2019'])).toEqual(['Legacy-UUID-2019']);
  });

  it('404s when the gated write is refused', async () => {
    const adapters = makeAdapters([FILE_A]);
    adapters.db.sessions.removeKnowledgeIdsWithUpdateAccess.mockResolvedValue(null);
    await expect(
      updateSession(user, { id: 'session-1', knowledgeIds: [FILE_A], knowledgeIdsMode: 'remove' }, adapters)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('updateSession - tutorial marker', () => {
  it('never writes a tutorial field a caller sends', async () => {
    const updateWithUpdateAccess = vi.fn((_user: unknown, data: unknown) => Promise.resolve(data));
    const adapters = {
      db: {
        sessions: {
          shareable: {
            findUpdateAccessById: vi.fn().mockResolvedValue({
              id: 'session-1',
              knowledgeIds: [],
              artifactIds: [],
              tags: [],
              name: 'Session',
              tutorial: { owner: 'core', moduleId: 'kept' },
            }),
          },
          updateWithUpdateAccess,
        },
        projects: { findAllBySessionId: vi.fn().mockResolvedValue([]) },
        fabFiles: { findAllByIds: vi.fn().mockResolvedValue([]) },
        caches: {},
      },
      storage: {},
    };
    await updateSession(
      { id: 'user-1' } as IUserDocument,
      { id: 'session-1', name: 'Renamed', tutorial: null } as never,
      adapters as never
    );
    expect(updateWithUpdateAccess).toHaveBeenCalled();
    for (const [, data] of updateWithUpdateAccess.mock.calls) expect(data).not.toHaveProperty('tutorial');
  });
});
