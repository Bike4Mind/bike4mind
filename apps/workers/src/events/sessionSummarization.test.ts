/**
 * The summary FabFile lookup is an ownership boundary: a sessionId is attacker-settable via
 * PUT /api/files/[id], so a lookup by session id alone can hand the summarizer a stranger's
 * document to overwrite. The `findOne` fake below honours whatever filter it is given, so
 * dropping the owner conjunct from the handler changes which document is selected and fails
 * these tests rather than quietly passing.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestError } from '@bike4mind/utils';
import { PERSISTED_SESSION_SUMMARY_TRIGGERS, StorageLimitError } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  fabFileStore: [] as Record<string, unknown>[],
  quests: [{ _id: 'q1', prompt: 'hello', reply: 'world' }] as Record<string, unknown>[],
  modelMessages: vi.fn(),
  modelChunks: [['A summary of the session.']] as (string | null)[][],
  findOne: vi.fn(),
  updateFabFile: vi.fn(),
  createFabFile: vi.fn(),
  sessionUpdate: vi.fn(),
  sessionUpdateWithUpdateAccess: vi.fn(async (_writer: unknown, data: Record<string, unknown>) => data),
  findUpdateAccessById: vi.fn(async () => ({ id: 'session-1' }) as unknown),
  publishTag: vi.fn(),
  recordSessionOperationalUsage: vi.fn(),
  payerCanFund: vi.fn(async () => true),
  logEvent: vi.fn(),
  upload: vi.fn(),
  deleteObject: vi.fn(),
  txnSession: { id: 'txn' },
  findPrefixArmLakes: vi.fn(
    async () => [] as { createdByUserId: string; fileTagPrefix: string; datalakeTag: string }[]
  ),
  findByDatalakeTag: vi.fn(async () => null as { createdByUserId: string } | null),
  canManageLake: vi.fn(() => false),
  assertLakeAdmission: vi.fn(),
  userFindById: vi.fn(async (id: string) => ({ id, isAdmin: false })),
  session: {} as Record<string, unknown>,
}));

// Passthrough the wrapper so the raw handler runs without connectDB / Config.
vi.mock('@workers/utils/eventContext', () => ({
  withEventContext: (fn: unknown) => fn,
}));

vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  SessionEvents: {
    Summarize: { schema: { parse: (properties: unknown) => properties } },
    Tag: { publish: h.publishTag },
  },
}));

vi.mock('@bike4mind/database', () => ({
  organizationRepository: { findIdsWithAdminRights: vi.fn(async () => ['org-1']) },
  Session: { findById: vi.fn(async () => h.session) },
  User: { findById: h.userFindById },
  Quest: {
    find: vi.fn(() => ({
      sort: () => ({
        limit: async (limit: number) => h.quests.slice(0, limit),
        skip: (offset: number) => ({ limit: async (limit: number) => h.quests.slice(offset, offset + limit) }),
      }),
    })),
  },
  sessionRepository: {
    update: h.sessionUpdate,
    updateWithUpdateAccess: h.sessionUpdateWithUpdateAccess,
    shareable: { findUpdateAccessById: h.findUpdateAccessById },
  },
  fabFileRepository: { findOne: h.findOne },
  dataLakeRepository: { find: vi.fn(), findByDatalakeTag: h.findByDatalakeTag },
  dataLakeAccessGrantRepository: {},
  adminSettingsRepository: {},
  // Scoped-override store the admission contract's lever (#1680) resolves through.
  scopedSettingsRepository: { findOverrides: vi.fn().mockResolvedValue([]) },
  userRepository: {},
  withTransaction: (fn: (session: unknown) => Promise<unknown>) => fn(h.txnSession),
}));

vi.mock('@bike4mind/services', () => ({
  fabFilesService: { updateFabFile: h.updateFabFile, createFabFile: h.createFabFile },
  dataLakeService: {
    loadPrefixArmCandidateLakes: h.findPrefixArmLakes,
    // Real (not faked) extraction logic: cheap, pure, and this is exactly what the code under
    // test needs to see the tags it passes as meta-tags or not.
    extractDataLakeMetaTags: (names: unknown[]) =>
      Array.from(
        new Set(
          names
            .filter((n): n is string => typeof n === 'string')
            .map(n => n.toLowerCase())
            .filter(n => n.startsWith('datalake:'))
        )
      ),
    canManageLake: h.canManageLake,
    assertLakeAdmission: h.assertLakeAdmission,
    // Real (not faked): a fixed test-only prefix, mirroring the shape of DATA_LAKES' opti: entry.
    extractStaticRegistryPrefixedTags: (names: unknown[]) =>
      names.filter((n): n is string => typeof n === 'string' && n.startsWith('opti:')),
    // Real (not faked): a fixed test-only static-registry datalakeTag, mirroring
    // DATA_LAKES' opti-knowledge entry (datalake:opti-knowledge, no owning DB document).
    isStaticRegistryDatalakeTag: (tag: string) => tag.toLowerCase() === 'datalake:opti-knowledge',
  },
}));

vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: {
    getOperationsModel: async () => ({
      modelId: 'test-model',
      modelInfo: { name: 'Test Model', backend: 'test' },
      llm: {
        complete: async (
          _modelId: string,
          _messages: unknown,
          _options: unknown,
          onChunk: (chunk: (string | null)[], completionInfo?: Record<string, unknown>) => Promise<void>
        ) => {
          h.modelMessages(_messages);
          for (const chunk of h.modelChunks) await onChunk(chunk);
          await onChunk([], { stopReason: 'end_turn', outputTokens: 0 });
        },
      },
    }),
  },
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({
    upload: h.upload,
    delete: h.deleteObject,
    getSignedUrl: vi.fn(async () => 'https://example.test/signed'),
  }),
}));

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: h.logEvent }));
vi.mock('@workers/events/recordSessionOperationalUsage', () => ({
  recordSessionOperationalUsage: h.recordSessionOperationalUsage,
}));

vi.mock('@workers/events/sessionOperationalCreditGate', () => ({ payerCanFundSessionOperation: h.payerCanFund }));

import { handler } from './sessionSummarization';
import { OPERATIONS_PER_SUMMARIZE_WITH_TAGGING } from '@bike4mind/server-utils/utils/sessionOperationCounts';

const OWNER = 'user-owner';
const STRANGER = 'user-stranger';
const SESSION_ID = 'session-1';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };

beforeEach(() => {
  h.quests = [{ _id: 'q1', prompt: 'hello', reply: 'world' }];
  h.modelChunks = [['A summary of the session.']];
  h.payerCanFund.mockResolvedValue(true);
});

const run = (properties: Record<string, unknown> = {}) =>
  (handler as unknown as (event: unknown, logger: unknown) => Promise<void>)(
    { event: 'session.summarize', properties: { sessionId: SESSION_ID, trigger: 'manual', ...properties } },
    logger
  );

describe('sessionSummarization summary-file lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks does not drop a mockRejectedValue, so an admission-refusal case would otherwise
    // leak its rejection into every later test.
    h.assertLakeAdmission.mockReset();
    h.fabFileStore.length = 0;
    h.session = { id: SESSION_ID, _id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockImplementation(
      async (filter: Record<string, unknown>) =>
        h.fabFileStore.find(doc => Object.entries(filter).every(([key, value]) => doc[key] === value)) ?? null
    );
    h.createFabFile.mockResolvedValue({ filePath: 'summary.txt', mimeType: 'text/plain' });
  });

  it('keeps the generated summary text out of the logs', async () => {
    await run();

    const logged = JSON.stringify([logger.info, logger.warn, logger.error, logger.debug].map(fn => fn.mock.calls));
    expect(logged).not.toContain('A summary of the session.');
  });

  it('looks the summary file up by session id AND the session owner', async () => {
    await run();

    expect(h.findOne).toHaveBeenCalledWith({ sessionId: SESSION_ID, userId: OWNER });
  });

  it('labels a new library file as an automatic summary', async () => {
    await run();

    expect(h.createFabFile).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({ fileName: '[Automatic summary] Notebook.txt' }),
      expect.anything()
    );
  });

  it('creates the summary file as a server upload, not a client one', async () => {
    await run();

    expect(h.createFabFile).toHaveBeenCalledWith(
      OWNER,
      expect.anything(),
      expect.objectContaining({ serverUpload: true })
    );
  });

  it('labels an existing summary file when refreshing it', async () => {
    h.fabFileStore.push({ id: 'summary-1', userId: OWNER, sessionId: SESSION_ID, fileName: 'Notebook Summary.txt' });

    await run();

    expect(h.updateFabFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'summary-1', fileName: '[Automatic summary] Notebook.txt' }),
      expect.anything()
    );
  });

  it('hands a refresh the transaction session and a delete on the files bucket', async () => {
    h.fabFileStore.push({ id: 'summary-1', userId: OWNER, sessionId: SESSION_ID, fileName: 'Notebook Summary.txt' });

    await run();

    const adapters = h.updateFabFile.mock.calls[0][2];
    expect(adapters.session).toBe(h.txnSession);
    await adapters.storage.delete('old/key');
    expect(h.deleteObject).toHaveBeenCalledExactlyOnceWith('old/key');
  });

  it('drops unjoinable prefix-arm tags when creating a new summary file', async () => {
    await run();

    expect(h.createFabFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ dropRefusedPrefixArmJoins: true })
    );
  });

  it("drops unjoinable prefix-arm tags on refresh and passes the user's admin orgs", async () => {
    h.fabFileStore.push({ id: 'summary-1', userId: OWNER, sessionId: SESSION_ID, fileName: 'Notebook Summary.txt' });

    await run();

    expect(h.updateFabFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ dropRefusedPrefixArmJoins: true, administeredOrgIds: ['org-1'] })
    );
  });

  it('leaves a stranger-owned file carrying the session id alone and creates its own summary', async () => {
    h.fabFileStore.push({
      id: 'fabfile-stranger',
      userId: STRANGER,
      sessionId: SESSION_ID,
      fileName: 'Their notes.txt',
      tags: [],
    });

    await run();

    expect(h.updateFabFile).not.toHaveBeenCalled();
    expect(h.createFabFile).toHaveBeenCalledWith(OWNER, expect.objectContaining({ userId: OWNER }), expect.anything());
  });

  it('refuses to summarize an owner-less session instead of running an unscoped lookup', async () => {
    // A missing userId would be dropped from the filter, leaving the lookup keyed on sessionId
    // alone. The event carries its own userId here, which is what gets an owner-less session
    // past the `!user` check on the spider and agent-run paths.
    h.session = { id: SESSION_ID, _id: SESSION_ID, name: 'Notebook', tags: [] };
    h.fabFileStore.push({ id: 'fabfile-stranger', userId: STRANGER, sessionId: SESSION_ID, tags: [] });

    await (handler as unknown as (event: unknown, logger: unknown) => Promise<void>)(
      { event: 'session.summarize', properties: { sessionId: SESSION_ID, userId: STRANGER, trigger: 'manual' } },
      logger
    );

    expect(h.findOne).not.toHaveBeenCalled();
    expect(h.updateFabFile).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('has no owner'));
  });

  it('stays silent about ownership on the healthy path', async () => {
    await run();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("updates the owner's existing summary file", async () => {
    h.fabFileStore.push({
      id: 'fabfile-owner',
      userId: OWNER,
      sessionId: SESSION_ID,
      fileName: 'Notebook Summary.txt',
      tags: [],
    });

    await run();

    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.updateFabFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'fabfile-owner' }),
      expect.anything()
    );
  });

  it('skips a re-summary that would grow the file past the quota, keeping the old file', async () => {
    h.fabFileStore.push({ id: 'fabfile-owner', userId: OWNER, sessionId: SESSION_ID, tags: [] });
    h.updateFabFile.mockRejectedValueOnce(
      new StorageLimitError('File size exceeds storage limit', {
        errorCode: 'storage_limit_exceeded',
        used_bytes: 0,
        limit_bytes: 1,
        requested_bytes: 2,
        owner: 'user',
      })
    );

    await expect(run()).resolves.toBeUndefined();

    // The rewrite is charged to the owner, so the update needs the user repository.
    expect(h.updateFabFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ db: expect.objectContaining({ users: expect.anything() }) })
    );
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not created or updated'));
  });

  // A stored meta-tag or prefix-arm content tag is never carried through by hand here -
  // reconcileLakeTags (called inside updateFabFile) preserves existing membership regardless of
  // what this door sends, so re-summarization can just pass the session's own tags through as-is
  // without silently evicting a lake-indexed file it never actually left.
  it("passes only the session's own tags to updateFabFile, relying on the callee to preserve lake membership", async () => {
    // The session (h.session.tags, defaulted to [] in beforeEach) carries neither signal - the
    // stored FabFile's existing meta-tag and prefix-arm tag are NOT manually carried through here.
    h.fabFileStore.push({
      id: 'fabfile-owner',
      userId: OWNER,
      sessionId: SESSION_ID,
      fileName: 'Notebook Summary.txt',
      tags: [
        { name: 'datalake:lake1', strength: 1 },
        { name: 'lk:invoices', strength: 1 },
      ],
    });

    await run();

    expect(h.updateFabFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tags: [] }),
      expect.anything()
    );
    expect(h.findPrefixArmLakes).not.toHaveBeenCalled();
  });

  // createFabFile's new lake-tag gate (see fabFileService/create.ts) now throws for a datalake:
  // meta-tag the session's user cannot manage, where before this PR it landed on the file
  // ungated - the bug #1101 describes. A stale/unmanageable tag on an otherwise-unrelated session
  // must not take the whole summary down with it.
  describe('an unmanageable datalake: tag on a brand-new summary', () => {
    beforeEach(() => {
      h.session = {
        id: SESSION_ID,
        _id: SESSION_ID,
        userId: OWNER,
        name: 'Notebook',
        tags: [{ name: 'datalake:someone-elses-lake' }, { name: 'plain' }],
      };
      h.canManageLake.mockReturnValue(false);
    });

    it('drops it and still creates the summary with the rest of the tags', async () => {
      await run();

      expect(h.createFabFile).toHaveBeenCalledTimes(1);
      const [, data] = h.createFabFile.mock.calls[0] as [string, { tags: { name: string }[] }];
      expect(data.tags.map(t => t.name)).toEqual(['plain']);
    });

    it('logs a warning naming the dropped tag', async () => {
      await run();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('datalake:someone-elses-lake'));
    });

    it('keeps a tag the session user CAN manage', async () => {
      h.findByDatalakeTag.mockResolvedValueOnce({ createdByUserId: OWNER });
      h.canManageLake.mockReturnValue(true);

      await run();

      const [, data] = h.createFabFile.mock.calls[0] as [string, { tags: { name: string }[] }];
      expect(data.tags.map(t => t.name)).toEqual(['datalake:someone-elses-lake', 'plain']);
    });
  });

  // The admission contract (#1680) is a SECOND refusal class on the same createFabFile call, so it
  // needs the same drop-and-warn treatment: the summary is the primary value this handler exists to
  // preserve, and a refusal here is deterministic - rethrowing would fail the event on every retry.
  describe('a datalake: tag the admission contract would refuse', () => {
    beforeEach(() => {
      h.session = {
        id: SESSION_ID,
        _id: SESSION_ID,
        userId: OWNER,
        name: 'Notebook',
        tags: [{ name: 'datalake:enforcing-lake' }, { name: 'plain' }],
      };
      // Manageable - it is the admission verdict, not authorization, that refuses this one.
      h.findByDatalakeTag.mockResolvedValue({ id: 'lake1', createdByUserId: OWNER });
      h.canManageLake.mockReturnValue(true);
      h.assertLakeAdmission.mockRejectedValue(new BadRequestError('"Lake" requires passages of 1000 tokens'));
    });

    it('drops the refused tag and still creates the RAG-indexed summary', async () => {
      await run();

      expect(h.createFabFile).toHaveBeenCalledTimes(1);
      const [, data] = h.createFabFile.mock.calls[0] as [string, { tags: { name: string }[] }];
      expect(data.tags.map(t => t.name)).toEqual(['plain']);
    });

    it('says the tag was refused at admission, not merely unmanageable', async () => {
      await run();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('refused at admission'));
    });

    it('lets a non-admission failure from the gate propagate', async () => {
      // Only a BadRequestError is a verdict; a settings-store outage must not be read as "refused".
      h.assertLakeAdmission.mockRejectedValue(new Error('settings store unreachable'));

      await expect(run()).rejects.toThrow('settings store unreachable');
      expect(h.createFabFile).not.toHaveBeenCalled();
    });
  });

  // A legacy static-registry content tag (e.g. opti:foo) predating this fix's rollout can be
  // sitting on a session too - same reasoning as the datalake: meta-tag case, no DB lookup needed
  // since that arm is admin-only.
  describe('a legacy static-registry content tag on a brand-new summary', () => {
    beforeEach(() => {
      h.session = {
        id: SESSION_ID,
        _id: SESSION_ID,
        userId: OWNER,
        name: 'Notebook',
        tags: [{ name: 'opti:legacy' }, { name: 'plain' }],
      };
    });

    it('drops it for a non-admin and still creates the summary with the rest of the tags', async () => {
      await run();

      const [, data] = h.createFabFile.mock.calls[0] as [string, { tags: { name: string }[] }];
      expect(data.tags.map(t => t.name)).toEqual(['plain']);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('opti:legacy'));
    });
  });

  // A static-registry lake's meta-tag (datalake:opti-knowledge) has no owning DB document, so
  // findByDatalakeTag returns null for it - naively treating that as "unmanageable" would drop
  // the tag even for an admin the real createFabFile gate would let keep it (bot review finding).
  describe('a static-registry datalake: meta-tag on a brand-new summary', () => {
    beforeEach(() => {
      h.session = {
        id: SESSION_ID,
        _id: SESSION_ID,
        userId: OWNER,
        name: 'Notebook',
        tags: [{ name: 'datalake:opti-knowledge' }, { name: 'plain' }],
      };
    });

    it('drops it for a non-admin with no DB lookup', async () => {
      await run();

      const [, data] = h.createFabFile.mock.calls[0] as [string, { tags: { name: string }[] }];
      expect(data.tags.map(t => t.name)).toEqual(['plain']);
      expect(h.findByDatalakeTag).not.toHaveBeenCalled();
    });

    it('keeps it for an admin, matching what createFabFile would actually allow', async () => {
      h.userFindById.mockResolvedValueOnce({ id: OWNER, isAdmin: true });

      await run();

      const [, data] = h.createFabFile.mock.calls[0] as [string, { tags: { name: string }[] }];
      expect(data.tags.map(t => t.name)).toEqual(['datalake:opti-knowledge', 'plain']);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});

// The credit pre-flight prices a callTagging summarize at OPERATIONS_PER_SUMMARIZE_WITH_TAGGING
// operational model calls (sessions/[id]/summary.ts, projects/[id]/sessions.ts). Nothing but this
// cascade justifies that number, so it is asserted against the real constant on BOTH legs: the
// summary's own settlement call and the Tag it publishes. Asserting only the Tag would leave the
// summary leg encoded in arithmetic (`constant - 1`) and let a handler that stopped settling its
// own call keep passing.
describe('sessionSummarization operational cascade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeAdmission.mockReset();
    h.fabFileStore.length = 0;
    h.session = { id: SESSION_ID, _id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockResolvedValue(null);
    h.createFabFile.mockResolvedValue({ filePath: 'summary.txt', mimeType: 'text/plain' });
  });

  it('queues exactly the cascaded operations the pre-flight charges for', async () => {
    await run({ callTagging: true });

    // The summary settles one operational call of its own; every Tag it publishes is another.
    // Both counted, then summed against the constant, so a change to either leg fails here.
    expect(h.recordSessionOperationalUsage).toHaveBeenCalledTimes(1);
    expect(h.publishTag).toHaveBeenCalledTimes(1);
    expect(h.recordSessionOperationalUsage.mock.calls.length + h.publishTag.mock.calls.length).toBe(
      OPERATIONS_PER_SUMMARIZE_WITH_TAGGING
    );
  });

  it('cascades nothing without callTagging, which is why tag.ts prices itself at one', async () => {
    await run();

    // One settled call and no cascade, so a plain Summarize is worth exactly one operation.
    expect(h.recordSessionOperationalUsage).toHaveBeenCalledTimes(1);
    expect(h.publishTag).not.toHaveBeenCalled();
  });
});

// `summaryAt` records WHEN a summary was made; `summaryTrigger` records WHY, and it is the only
// thing separating a summarization the engine decided to run from one a user asked for - the
// question apps/client/pages/api/admin/sessions/[id]/index.ts exists to answer when someone
// queries summarization spend. The handler assigns it to the in-memory document and there is no
// `.save()` on this path, so unless the repository update names it the field is never stored.
describe('sessionSummarization provenance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeAdmission.mockReset();
    h.fabFileStore.length = 0;
    h.session = { id: SESSION_ID, _id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockResolvedValue(null);
    h.createFabFile.mockResolvedValue({ filePath: 'summary.txt', mimeType: 'text/plain' });
  });

  // Derived from the persisted list, so a new reason-it-happened picks up handler coverage for free
  // and a decision-only reason like 'throttling' is excluded by construction rather than by a filter
  // this test has to remember to keep.
  it.each([...PERSISTED_SESSION_SUMMARY_TRIGGERS])('writes the %s trigger alongside the summary', async trigger => {
    await run({ trigger });

    expect(h.sessionUpdateWithUpdateAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: SESSION_ID,
        summary: 'A summary of the session.',
        summaryAt: expect.any(Date),
        summaryTrigger: trigger,
      }),
      undefined
    );
  });

  // The event schema makes `trigger` optional, and Mongoose strips an undefined value out of the
  // `$set` rather than clearing the path - so a re-summarization published without one would
  // leave the PREVIOUS trigger next to a fresh `summaryAt`. No in-repo publisher omits it
  // (summary.ts sends 'manual', spider 'spider', projects 'project', persistRunAsQuest 'earlyMilestone',
  // and the completion + image paths only publish when shouldSummarizeSession returned one).
  it('sends the key as undefined rather than inventing a trigger when the event omits it', async () => {
    await run({ trigger: undefined });

    const [, update] = h.sessionUpdateWithUpdateAccess.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(update).toHaveProperty('summaryTrigger');
    expect(update.summaryTrigger).toBeUndefined();
  });
});

describe('sessionSummarization requester write-time re-check', () => {
  const SHAREE = 'user-sharee';

  beforeEach(() => {
    vi.clearAllMocks();
    h.sessionUpdateWithUpdateAccess.mockImplementation(async (_writer, data) => data);
    h.findUpdateAccessById.mockResolvedValue({ id: SESSION_ID });
    h.userFindById.mockImplementation(async (id: string) => ({ id, isAdmin: false }));
    h.assertLakeAdmission.mockReset();
    h.fabFileStore.length = 0;
    h.session = { id: SESSION_ID, _id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockResolvedValue(null);
    h.createFabFile.mockResolvedValue({ filePath: 'summary.txt', mimeType: 'text/plain' });
  });

  it('writes the summary through the requester-gated update and forwards the requester to tagging', async () => {
    h.sessionUpdateWithUpdateAccess.mockResolvedValue({ id: SESSION_ID });

    await run({ requesterId: SHAREE, callTagging: true });

    expect(h.sessionUpdateWithUpdateAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: SHAREE }),
      expect.objectContaining({ id: SESSION_ID, summary: 'A summary of the session.', summaryTrigger: 'manual' }),
      { includeGlobalWrite: true }
    );
    expect(h.publishTag).toHaveBeenCalledWith({ sessionId: SESSION_ID, requesterId: SHAREE, payerId: undefined });
  });

  it.each([OWNER, SHAREE, 'user-payer'])(
    'skips queued AI work when %s is pending review at execution',
    async heldId => {
      h.userFindById.mockImplementation(async id => ({
        id,
        isAdmin: false,
        ...(id === heldId ? { riskScore: { reviewState: 'pending' as const } } : {}),
      }));
      const requesterId = heldId === OWNER ? undefined : SHAREE;
      await run({ requesterId, payerId: 'user-payer', callTagging: true });
      expect(h.modelMessages).not.toHaveBeenCalled();
      expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
      expect(h.sessionUpdateWithUpdateAccess).not.toHaveBeenCalled();
      expect(h.publishTag).not.toHaveBeenCalled();
    }
  );

  it('bills the sharee who asked, not the owner', async () => {
    h.sessionUpdateWithUpdateAccess.mockResolvedValue({ id: SESSION_ID });

    await run({ requesterId: SHAREE });

    expect(h.recordSessionOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: SHAREE }) })
    );
  });

  it('bills the named payer and forwards it to the tag job it queues', async () => {
    h.sessionUpdateWithUpdateAccess.mockResolvedValue({ id: SESSION_ID });

    await run({ payerId: 'user-admin', callTagging: true });

    expect(h.recordSessionOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'user-admin' }) })
    );
    expect(h.publishTag).toHaveBeenCalledWith({ sessionId: SESSION_ID, requesterId: undefined, payerId: 'user-admin' });
  });

  it('bills once when a failed summary write is replayed', async () => {
    h.sessionUpdateWithUpdateAccess.mockRejectedValueOnce(new Error('write failed'));

    await expect(run({ requesterId: SHAREE })).rejects.toThrow('write failed');
    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();

    await expect(run({ requesterId: SHAREE })).resolves.toBeUndefined();
    expect(h.modelMessages).toHaveBeenCalledTimes(2);
    expect(h.recordSessionOperationalUsage).toHaveBeenCalledTimes(1);
  });

  it('stops before the FabFile, upload and tag job when the requester lost access mid-run', async () => {
    h.sessionUpdateWithUpdateAccess.mockResolvedValue(null);

    await run({ requesterId: SHAREE, callTagging: true });

    expect(h.recordSessionOperationalUsage).toHaveBeenCalledTimes(1);
    expect(h.sessionUpdate).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.updateFabFile).not.toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.publishTag).not.toHaveBeenCalled();
    expect(h.logEvent).not.toHaveBeenCalled();
  });

  it('writes as the owner, still gated on not-deleted, for a run with no requester', async () => {
    await run();

    expect(h.sessionUpdateWithUpdateAccess).toHaveBeenCalledWith(
      { id: OWNER, groups: [] },
      expect.objectContaining({ id: SESSION_ID }),
      undefined
    );
    expect(h.findUpdateAccessById).not.toHaveBeenCalled();
    expect(h.sessionUpdate).not.toHaveBeenCalled();
  });

  it('writes nothing and creates no FabFile when a requester-less run finds the session deleted', async () => {
    h.sessionUpdateWithUpdateAccess.mockResolvedValue(null);

    await run({ callTagging: true });

    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.updateFabFile).not.toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.publishTag).not.toHaveBeenCalled();
  });

  it('skips the LLM call and its billing when the requester was revoked while the job was queued', async () => {
    h.findUpdateAccessById.mockResolvedValue(null);

    await run({ requesterId: SHAREE, callTagging: true });

    expect(h.findUpdateAccessById).toHaveBeenCalledWith(expect.objectContaining({ id: SHAREE }), SESSION_ID, {
      includeGlobalWrite: true,
    });
    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
    expect(h.sessionUpdateWithUpdateAccess).not.toHaveBeenCalled();
  });

  it('runs no model and records no usage when the payer cannot fund the operation', async () => {
    h.payerCanFund.mockResolvedValue(false);

    await run({ callTagging: true });

    expect(h.payerCanFund).toHaveBeenCalledWith(expect.objectContaining({ payerId: OWNER }));
    expect(h.modelMessages).not.toHaveBeenCalled();
    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.publishTag).not.toHaveBeenCalled();
  });

  it('skips the run when the requester no longer exists', async () => {
    h.userFindById.mockImplementation(async (id: string) => (id === SHAREE ? null : { id, isAdmin: false }) as never);

    await run({ requesterId: SHAREE });

    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
    expect(h.sessionUpdateWithUpdateAccess).not.toHaveBeenCalled();
  });
});

describe('sessionSummarization when the summary file cannot be stored', () => {
  const refusal = (errorCode: 'storage_limit_exceeded' | 'file_too_large') =>
    new StorageLimitError('reworded message that matches nothing', {
      errorCode,
      used_bytes: 0,
      limit_bytes: 1,
      requested_bytes: 2,
      owner: 'user',
    });

  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeAdmission.mockReset();
    h.fabFileStore.length = 0;
    h.session = { id: SESSION_ID, _id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockImplementation(async () => null);
  });

  it('swallows a storage quota refusal and warns, whatever its message says', async () => {
    h.createFabFile.mockRejectedValue(refusal('storage_limit_exceeded'));

    await expect(run()).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Storage limit exceeded'));
  });

  it('rethrows a per-file size refusal', async () => {
    h.createFabFile.mockRejectedValue(refusal('file_too_large'));

    await expect(run()).rejects.toBeInstanceOf(StorageLimitError);
  });

  it('rethrows a plain error even when its message quotes the old storage text', async () => {
    h.createFabFile.mockRejectedValue(new Error('File size exceeds storage limit'));

    await expect(run()).rejects.toThrow('File size exceeds storage limit');
  });
});

describe('sessionSummarization stopped turns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeAdmission.mockReset();
    h.session = { id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockResolvedValue(null);
    h.createFabFile.mockResolvedValue({ filePath: 'summary.txt', mimeType: 'text/plain' });
    h.quests = [
      { _id: 'q1', prompt: 'cancelled ask', status: 'stopped', replies: [] },
      { _id: 'q2', prompt: 'partial ask', status: 'stopped', replies: ['partial answer'] },
    ];
  });

  it('excludes cancelled prompts while preserving stopped partial answers in the model payload', async () => {
    await run();

    const messages = h.modelMessages.mock.calls[0][0];
    expect(messages).toContainEqual({ role: 'user', content: 'Question: partial ask\nAnswer: partial answer' });
    expect(JSON.stringify(messages)).not.toContain('cancelled ask');
  });

  it('looks past a full cancelled page to find the next replayable turn', async () => {
    h.quests = [
      ...Array.from({ length: 5 }, (_, index) => ({
        _id: `cancelled-${index}`,
        prompt: `cancelled ask ${index}`,
        status: 'stopped',
        replies: [],
      })),
      { _id: 'completed', prompt: 'completed ask', status: 'done', replies: ['completed answer'] },
    ];
    await run();

    const messages = h.modelMessages.mock.calls[0][0];
    expect(messages).toContainEqual({ role: 'user', content: 'Question: completed ask\nAnswer: completed answer' });
    expect(JSON.stringify(messages)).not.toContain('cancelled ask');
  });

  it('stops at the end of a full cancelled page without calling the model', async () => {
    h.quests = Array.from({ length: 5 }, (_, index) => ({
      _id: `cancelled-${index}`,
      prompt: 'cancelled ask',
      status: 'stopped',
      replies: [],
    }));
    await run();

    expect(h.modelMessages).not.toHaveBeenCalled();
    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
  });

  it('leaves the stored summary alone when all new turns were cancelled', async () => {
    h.quests = [h.quests[0]];
    h.session.summary = 'Existing summary';
    await run();

    expect(h.modelMessages).not.toHaveBeenCalled();
    expect(h.session.summary).toBe('Existing summary');
    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
  });
});

// A completed model call can carry no text (a declined input, an empty reply). That is an outcome
// of the input, not a fault: throwing makes the async invoke retry it and then park it in the
// session-enrichment DLQ, which pages as an unhandled failure.
describe('sessionSummarization when the model returns no text', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeAdmission.mockReset();
    h.fabFileStore.length = 0;
    h.session = { id: SESSION_ID, _id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
    h.findOne.mockResolvedValue(null);
    h.createFabFile.mockResolvedValue({ filePath: 'summary.txt', mimeType: 'text/plain' });
  });

  it.each([
    ['no chunks at all', []],
    ['only empty and null parts', [[''], [null], ['   ']]],
  ])('resolves with a warning and writes nothing for %s', async (_label, chunks) => {
    h.modelChunks = chunks as (string | null)[][];

    await expect(run({ callTagging: true })).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('no summary text'),
      expect.objectContaining({ stopReason: 'end_turn', outputTokens: 0 })
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(h.sessionUpdateWithUpdateAccess).not.toHaveBeenCalled();
    expect(h.sessionUpdate).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.publishTag).not.toHaveBeenCalled();
  });

  it('keeps the previous summary on the session object', async () => {
    h.session = { ...h.session, summary: 'Earlier summary.' };
    h.modelChunks = [];

    await run();

    expect(h.session.summary).toBe('Earlier summary.');
  });

  it('still records the usage of the completed call', async () => {
    h.modelChunks = [];

    await run();

    expect(h.recordSessionOperationalUsage).toHaveBeenCalledTimes(1);
  });
});

// A notebook with no quests (e.g. a brand-new one attached to a project) has no summary id yet, so
// the "nothing new" exit does not fire. Building a request from zero turns sends the model a blank
// user message, which every backend refuses with EmptyConversationError.
describe('sessionSummarization with no quests at all', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.quests = [];
    h.session = { id: SESSION_ID, userId: OWNER, name: 'Notebook', tags: [] };
  });

  it('skips the model call for a never-summarized empty notebook', async () => {
    await expect(run({ trigger: 'project', callTagging: true })).resolves.toBeUndefined();

    expect(h.modelMessages).not.toHaveBeenCalled();
    expect(h.payerCanFund).not.toHaveBeenCalled();
    expect(h.recordSessionOperationalUsage).not.toHaveBeenCalled();
    expect(h.createFabFile).not.toHaveBeenCalled();
    expect(h.publishTag).not.toHaveBeenCalled();
  });

  it('keeps the previous summary when the operations model changed but no quests remain', async () => {
    h.session = { ...h.session, summary: 'Earlier summary.', summaryModelId: 'older-model', summaryAt: new Date() };

    await expect(run()).resolves.toBeUndefined();

    expect(h.modelMessages).not.toHaveBeenCalled();
    expect(h.session.summary).toBe('Earlier summary.');
    expect(h.sessionUpdateWithUpdateAccess).not.toHaveBeenCalled();
  });
});
