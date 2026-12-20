import { FeedbackAiModel, FeedbackModel } from '@bike4mind/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  CampaignWatchModel,
  Session,
  adminAuditLogRepository,
  fabFileRepository,
  installedAppBundleRepository,
  installedAppRepository,
  sessionRepository,
} from '@bike4mind/database';
import {
  APP_BRIDGE_API_VERSION,
  AppIdSchema,
  ConcurrencyConflictError,
  computeAppBundleHash,
  FeedbackStatus,
  type AppBundleContent,
} from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get: (_, key) => ({ value: `test-${String(key)}`, name: `test-${String(key)}` }),
  }),
}));

const effects = vi.hoisted(() => ({
  deleteImportPrefix: vi.fn(),
  deleteGenerated: vi.fn(),
  deletePrefix: vi.fn(),
  deleteFile: vi.fn(),
  sendCompleteEmail: vi.fn(),
  deleteGeneratedPrefix: vi.fn(),
}));
vi.mock('@bike4mind/fab-pipeline', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/fab-pipeline')>()),
  S3Storage: class {
    constructor(private readonly bucketName: string) {}
    deletePermanently = effects.deleteFile;
    deletePrefixPermanently(prefix: string) {
      return effects.deleteImportPrefix(this.bucketName, prefix);
    }
  },
}));
vi.mock('../utils/storage/index', () => ({
  getGeneratedImageStorage: () => ({
    delete: effects.deleteGenerated,
    deletePermanently: effects.deleteGenerated,
    deletePrefixPermanently: effects.deleteGeneratedPrefix,
  }),
  getPublishedArtifactsStorage: () => ({
    deletePrefix: effects.deletePrefix,
    deletePrefixPermanently: effects.deletePrefix,
  }),
  getFilesStorage: () => ({
    delete: effects.deleteFile,
    deletePermanently: effects.deleteFile,
    deletePrefix: effects.deletePrefix,
    deletePrefixPermanently: effects.deletePrefix,
  }),
  getAppFilesStorage: () => ({ delete: effects.deleteFile, deletePermanently: effects.deleteFile }),
}));
vi.mock('../services/publish/purgeUserPublishedArtifacts', () => ({
  purgeUserPublishedArtifacts: vi.fn(),
}));
vi.mock('../skillMarket/market', () => ({ withdrawAuthorListings: vi.fn() }));
vi.mock('../auth/signupNetworkLimits', () => ({ retainDeletedSignupTraces: vi.fn() }));
vi.mock('../analytics/signupEvents', () => ({ emitBillingEvent: vi.fn() }));
vi.mock('./accountDeletionEmail', () => ({ sendAccountDeletionCompleteEmail: effects.sendCompleteEmail }));
vi.mock('../billing/cancelAccountSubscriptions', () => ({
  cancelAccountSubscriptions: vi.fn(async () => ({ canceled: [], failed: [] })),
  readAccountSubscriptionCustomerIds: vi.fn(async () => []),
  SINGLE_USER_CANCEL_BUDGET_MS: 1000,
  NO_SUBSCRIPTIONS_CANCELED: { canceled: [], failed: [] },
}));

import { purgeAccountContent } from './purgeAccountContent';
import { SubjectMatcher } from '../dataSubject/subjectMatcher';
import { completeAccountDeletion, type ErasureRegistry } from './completeAccountDeletion';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: MongoMemoryReplSet;
const ownerId = new mongoose.Types.ObjectId().toString();
const otherOwnerId = new mongoose.Types.ObjectId().toString();
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const assertLease = vi.fn(async () => undefined);
const collection = (name: string) => mongoose.connection.collection(mongoose.model(name).collection.name);

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  effects.deleteImportPrefix.mockReset().mockResolvedValue(undefined);
  effects.deleteGenerated.mockResolvedValue(undefined);
  effects.deletePrefix.mockResolvedValue(undefined);
  effects.deleteFile.mockResolvedValue(undefined);
  effects.sendCompleteEmail.mockResolvedValue(undefined);
  assertLease.mockResolvedValue(undefined);
  for (const modelName of mongoose.modelNames()) await collection(modelName).deleteMany({});
});

// These purges are self-serve, so the erasure registry is never consulted.
const erasureRegistry: ErasureRegistry = {
  assertReady: () => {},
  scope: async () => [],
  erase: async () => {},
  audit: async () => ({ remaining: [], unclassified: [] }),
};

describe('permanent personal-content purge', () => {
  it('removes a deleted account from shared watches and clears its ownership', async () => {
    const watch = await CampaignWatchModel.create({
      name: 'Shared watch',
      userIds: [ownerId, otherOwnerId],
      ownerId,
      cohortKey: 'purge-test',
      status: 'open',
    });
    await purgeAccountContent(ownerId, { assertLease, logger });
    const retained = await CampaignWatchModel.findById(watch._id).lean();
    expect(retained?.userIds).toEqual([otherOwnerId]);
    expect(retained?.ownerId).toBeNull();
    expect(retained?.status).toBe('open');
  });
  it('retains the real account and purge marker after object failure, then removes content and User before emailing completion', async () => {
    const notebookId = new mongoose.Types.ObjectId();
    const fileId = new mongoose.Types.ObjectId();
    const notebookImport = `notebooks/${ownerId}/archive.json`;
    const storedObjects = new Set(['private-upload', 'private-generated', notebookImport]);
    effects.deleteImportPrefix.mockImplementation(async (_bucket: string, prefix: string) => {
      for (const key of storedObjects) if (key.startsWith(prefix)) storedObjects.delete(key);
    });
    await collection('OrgAdminNotificationPref').insertOne({ userId: ownerId, organizationId: 'team', kinds: {} });
    await collection('OrgAlertNotification').insertOne({ subjectUserId: ownerId, organizationId: 'team' });
    await collection('Inbox').insertOne({ receiverId: ownerId, organizationAlert: true });
    const completionSnapshots: { remainingRows: number[]; remainingObjects: number }[] = [];
    await collection('User').insertOne({
      _id: new mongoose.Types.ObjectId(ownerId),
      email: 'purge@example.test',
      createdAt: new Date('2025-01-01'),
      deletion: { requestedAt: new Date('2026-01-01'), scheduledFor: new Date('2026-01-15'), source: 'self' },
    });
    await collection(Session.modelName).insertOne({ _id: notebookId, userId: ownerId });
    await collection('Quest').insertOne({ sessionId: String(notebookId), images: ['private-generated'] });
    await collection('FabFile').insertOne({
      _id: fileId,
      userId: ownerId,
      filePath: 'private-upload',
      fileName: 'private.txt',
      tags: [],
      moderationStatus: 'clean',
    });
    await collection('FabFileChunk').insertOne({ fabFileId: String(fileId), content: 'private extracted text' });
    effects.deleteFile.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).rejects.toThrow('storage unavailable');
    expect(await collection('User').findOne({ _id: new mongoose.Types.ObjectId(ownerId) })).toMatchObject({
      deletion: { purgeStartedAt: expect.any(Date) },
    });
    expect(await collection('FabFile').findOne({ _id: fileId })).not.toBeNull();
    expect(effects.sendCompleteEmail).not.toHaveBeenCalled();
    effects.deleteFile.mockImplementation(async (key: string) => {
      storedObjects.delete(key);
    });
    effects.deleteGenerated.mockImplementation(async (key: string) => {
      storedObjects.delete(key);
    });
    effects.sendCompleteEmail.mockImplementation(async () => {
      completionSnapshots.push({
        remainingRows: await Promise.all([
          collection('User').countDocuments({ _id: new mongoose.Types.ObjectId(ownerId) }),
          collection(Session.modelName).countDocuments({ _id: notebookId }),
          collection('Quest').countDocuments({ sessionId: String(notebookId) }),
          collection('FabFile').countDocuments({ _id: fileId }),
          collection('FabFileChunk').countDocuments({ fabFileId: String(fileId) }),
          collection('OrgAdminNotificationPref').countDocuments({ userId: ownerId }),
          collection('OrgAlertNotification').countDocuments({ subjectUserId: ownerId }),
          collection('Inbox').countDocuments({ receiverId: ownerId, organizationAlert: true }),
        ]),
        remainingObjects: storedObjects.size,
      });
    });
    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).resolves.toEqual({ deleted: true });
    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).resolves.toEqual({
      deleted: false,
      reason: 'not_found',
    });
    expect(effects.deleteImportPrefix).toHaveBeenCalledWith('test-historyImportBucket', `notebooks/${ownerId}/`);
    expect(effects.sendCompleteEmail).toHaveBeenCalledExactlyOnceWith('purge@example.test');
    expect(completionSnapshots).toEqual([{ remainingRows: [0, 0, 0, 0, 0, 0, 0, 0], remainingObjects: 0 }]);
  });
  it('keeps the account retryable when notebook-import deletion fails, then completes after retry', async () => {
    await collection('User').insertOne({
      _id: new mongoose.Types.ObjectId(ownerId),
      username: 'import-owner',
      email: 'imports@example.test',
      deletion: { requestedAt: new Date(0), scheduledFor: new Date(0), source: 'self' },
    });
    effects.deleteImportPrefix.mockRejectedValueOnce(new Error('notebook imports unavailable'));

    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).rejects.toThrow(
      'notebook imports unavailable'
    );
    expect(await collection('User').findOne({ _id: new mongoose.Types.ObjectId(ownerId) })).toMatchObject({
      deletion: { purgeStartedAt: expect.any(Date) },
    });
    expect(effects.sendCompleteEmail).not.toHaveBeenCalled();

    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).resolves.toEqual({ deleted: true });
    expect(effects.deleteImportPrefix).toHaveBeenCalledTimes(2);
    expect(effects.deleteImportPrefix).toHaveBeenLastCalledWith('test-historyImportBucket', `notebooks/${ownerId}/`);
    expect(effects.sendCompleteEmail).toHaveBeenCalledExactlyOnceWith('imports@example.test');
  });

  it('hard-deletes notebooks, messages and personal content including tombstones, preserving other owners and org content', async () => {
    const notebookId = new mongoose.Types.ObjectId();
    const otherNotebookId = new mongoose.Types.ObjectId();
    const personalOrganizationId = new mongoose.Types.ObjectId();
    await collection('Organization').insertOne({ _id: personalOrganizationId, userId: ownerId, personal: true });
    await collection(Session.modelName).insertMany([
      { _id: notebookId, userId: ownerId, deletedAt: new Date() },
      { _id: otherNotebookId, userId: otherOwnerId, users: [{ userId: ownerId }] },
    ]);
    await collection('Quest').insertMany([
      { sessionId: String(notebookId), userId: ownerId, prompt: 'private prompt', images: ['private-image'] },
      { sessionId: String(otherNotebookId), userId: otherOwnerId, prompt: 'independent copy' },
    ]);
    await collection('Project').insertMany([
      { userId: ownerId, name: 'private project', deletedAt: new Date() },
      { userId: ownerId, organizationId: String(personalOrganizationId), name: 'personal workspace project' },
      { userId: ownerId, organizationId: 'org-1', name: 'org project' },
      { userId: otherOwnerId, name: 'other project', users: [{ userId: ownerId }] },
    ]);
    await collection('Artifact').insertOne({ id: 'personal-artifact', userId: ownerId });
    await collection('ArtifactContent').insertOne({ artifactId: 'personal-artifact', content: 'private content' });
    await collection('ArtifactVersion').insertOne({ artifactId: 'personal-artifact', content: 'old private content' });
    await collection('UsageEvent').insertMany([
      { userId: ownerId, ownerType: 'User', ownerId, requestId: 'personal-usage' },
      {
        userId: ownerId,
        ownerType: 'Organization',
        ownerId: String(personalOrganizationId),
        requestId: 'personal-workspace-usage',
      },
      {
        userId: ownerId,
        ownerType: 'Organization',
        ownerId: 'org-1',
        requestId: 'org-usage',
        sessionId: String(notebookId),
        dataLakeId: 'private-lake',
        apiKeyId: 'private-key',
        inputTokens: 123,
      },
    ]);
    for (const modelName of ['GenerationJob', 'Activity']) {
      await collection(modelName).insertMany([
        { ownerType: 'User', ownerId, payload: { prompt: 'personal job' } },
        {
          ownerType: 'Organization',
          ownerId: String(personalOrganizationId),
          payload: { prompt: 'personal workspace job' },
        },
        { ownerType: 'Organization', ownerId: 'org-1', payload: { prompt: 'organization job' } },
      ]);
    }
    await collection('Annotation').insertOne({
      authorId: ownerId,
      publicId: 'another-owner-page',
      body: 'annotation',
      deletedAt: null,
    });
    await collection('UserApiKeyAuditLog').insertOne({
      actorUserId: ownerId,
      action: 'revoke',
      expiresAt: new Date('2027-01-01'),
    });

    await purgeAccountContent(ownerId, { logger, assertLease });

    expect(await collection(Session.modelName).findOne({ _id: notebookId })).toBeNull();
    expect(await collection('Quest').countDocuments({ sessionId: String(notebookId) })).toBe(0);
    expect(effects.deleteGenerated).toHaveBeenCalledWith('private-image');
    expect(await collection('Artifact').countDocuments({ userId: ownerId })).toBe(0);
    expect(await collection('ArtifactContent').countDocuments({ artifactId: 'personal-artifact' })).toBe(0);
    expect(await collection('ArtifactVersion').countDocuments({ artifactId: 'personal-artifact' })).toBe(0);
    expect(await collection('UsageEvent').countDocuments({ ownerType: 'User', ownerId })).toBe(0);
    expect(await collection('UsageEvent').countDocuments({ ownerId: String(personalOrganizationId) })).toBe(0);
    const organizationUsage = await collection('UsageEvent').findOne({ ownerId: 'org-1' });
    expect(organizationUsage).toMatchObject({ userId: 'deleted-account', ownerType: 'Organization', inputTokens: 123 });
    expect(organizationUsage?.requestId).not.toBe('org-usage');
    for (const field of ['sessionId', 'dataLakeId', 'apiKeyId']) expect(organizationUsage).not.toHaveProperty(field);
    for (const modelName of ['GenerationJob', 'Activity']) {
      expect(await collection(modelName).countDocuments({ ownerId: String(personalOrganizationId) })).toBe(0);
      expect(await collection(modelName).countDocuments({ ownerId: 'org-1' })).toBe(1);
    }
    expect(await collection('Annotation').findOne({ authorId: ownerId })).toMatchObject({
      deletedAt: expect.any(Date),
    });
    expect(await collection('UserApiKeyAuditLog').countDocuments({ actorUserId: ownerId })).toBe(1);
    expect(await collection('Project').countDocuments({ userId: ownerId, organizationId: null })).toBe(0);
    expect(await collection('Project').countDocuments({ organizationId: String(personalOrganizationId) })).toBe(0);
    expect(await collection('Project').findOne({ organizationId: 'org-1' })).not.toBeNull();
    expect(await collection('Quest').findOne({ sessionId: String(otherNotebookId) })).not.toBeNull();
    expect(
      await collection('MemoryPrincipalKey').findOne({ principalKind: 'user', principalId: ownerId })
    ).toMatchObject({ destroyedAt: expect.any(Date) });
    expect(
      await collection('MemoryPrincipalKey').findOne({
        principalKind: 'user',
        principalId: ownerId,
        dek: { $exists: true },
      })
    ).toBeNull();
  });

  it("retires another user's install of a purged artifact before the artifact goes, retrying after a failure", async () => {
    const artifactId = 'shared-artifact';
    await collection('Artifact').insertOne({ id: artifactId, userId: ownerId, visibility: 'public' });
    const content = {
      manifest: {
        manifest_version: 1,
        api_version: APP_BRIDGE_API_VERSION,
        name: 'App',
        entry: 'index.html',
        capabilities: [],
      },
      files: [
        { path: 'index.html', size: 1, hash: `sha256:${'c'.repeat(64)}`, content_type: 'text/html; charset=utf-8' },
      ],
    } satisfies AppBundleContent;
    const hash = await computeAppBundleHash(content);
    const AT = new Date('2026-12-01T00:00:00.000Z');
    const source = { ownerId: otherOwnerId, artifactId, artifactVersion: 1 };
    await installedAppBundleRepository.insertIfAbsent(
      source,
      { hash, content, runtimePaths: [], generation: 'gen1' },
      AT
    );
    const appId = AppIdSchema.parse(`a${'1'.padStart(24, '0')}`);
    await installedAppRepository.insert({
      app_id: appId,
      owner_id: otherOwnerId,
      organization_id: null,
      artifact_id: artifactId,
      artifact_version: 1,
      bundle_hash: hash,
      name: 'App',
      grants: [],
      declined: [],
      status: { state: 'active' },
      created_at: AT.toISOString(),
      updated_at: AT.toISOString(),
    });
    const installerPrefix = `installed-apps/owners/${otherOwnerId}/bundles/gen1/`;
    effects.deletePrefix.mockImplementation(async (prefix: string) => {
      if (prefix === installerPrefix) {
        effects.deletePrefix.mockImplementation(async () => undefined);
        throw new Error('bundle storage unavailable');
      }
    });

    await expect(purgeAccountContent(ownerId, { logger, assertLease })).rejects.toThrow(AggregateError);
    expect(await collection('Artifact').findOne({ id: artifactId })).toMatchObject({ deletedAt: expect.any(Date) });
    expect((await installedAppRepository.findByAppId(appId))?.status).toMatchObject({
      state: 'revoked',
      reason: 'artifact_deleted',
    });

    await purgeAccountContent(ownerId, { logger, assertLease });
    expect(effects.deletePrefix).toHaveBeenCalledWith(installerPrefix);
    expect(await installedAppBundleRepository.findBySource(source)).toBeNull();
    expect(await collection('Artifact').countDocuments({ id: artifactId })).toBe(0);
  });

  it('rejects stale grant writes after removing a deleted project from surviving documents', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const fileId = new mongoose.Types.ObjectId();
    const notebookId = new mongoose.Types.ObjectId();
    const users = [{ userId: otherOwnerId, projectId: String(projectId), accessType: ['read'] }];
    await collection('Project').insertOne({ _id: projectId, userId: ownerId });
    await collection('FabFile').insertOne({ _id: fileId, userId: otherOwnerId, users, __v: 0 });
    await collection(Session.modelName).insertOne({ _id: notebookId, userId: otherOwnerId, users, __v: 0 });
    const staleFile = await fabFileRepository.findById(String(fileId));
    const staleNotebook = await sessionRepository.findById(String(notebookId));
    if (!staleFile || !staleNotebook) throw new Error('Expected surviving document fixtures');

    await purgeAccountContent(ownerId, { logger, assertLease });

    const staleFileWrite = { id: staleFile.id, users: staleFile.users, __v: 0 };
    await expect(fabFileRepository.updateGuarded(staleFileWrite, { includeDeleted: true })).rejects.toBeInstanceOf(
      ConcurrencyConflictError
    );
    const staleNotebookWrite = { id: staleNotebook.id, users: staleNotebook.users, __v: 0 };
    await expect(sessionRepository.updateGuarded(staleNotebookWrite, { includeDeleted: true })).rejects.toBeInstanceOf(
      ConcurrencyConflictError
    );
    expect(await collection('FabFile').findOne({ _id: fileId })).toMatchObject({ users: [], __v: 1 });
    expect(await collection(Session.modelName).findOne({ _id: notebookId })).toMatchObject({ users: [], __v: 1 });
  });

  it('rolls back account and personal workspace deletion after an audit failure, then retries once', async () => {
    const personalOrganizationId = new mongoose.Types.ObjectId();
    await collection('User').insertOne({
      _id: new mongoose.Types.ObjectId(ownerId),
      email: 'audit-retry@example.test',
      createdAt: new Date('2025-01-01'),
      deletion: { requestedAt: new Date('2026-01-01'), scheduledFor: new Date('2026-01-15'), source: 'self' },
    });
    await collection('Organization').insertOne({ _id: personalOrganizationId, userId: ownerId, personal: true });
    const append = vi.spyOn(adminAuditLogRepository, 'append').mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).rejects.toThrow('audit unavailable');
    expect(await collection('User').findOne({ _id: new mongoose.Types.ObjectId(ownerId) })).toMatchObject({
      deletion: { purgeStartedAt: expect.any(Date) },
    });
    expect(await collection('Organization').findOne({ _id: personalOrganizationId })).not.toBeNull();
    expect(await collection('AdminAuditLog').countDocuments({ 'target.id': ownerId })).toBe(0);
    expect(effects.sendCompleteEmail).not.toHaveBeenCalled();

    await expect(completeAccountDeletion(ownerId, { logger, erasureRegistry })).resolves.toEqual({ deleted: true });
    expect(await collection('User').findOne({ _id: new mongoose.Types.ObjectId(ownerId) })).toBeNull();
    expect(await collection('Organization').findOne({ _id: personalOrganizationId })).toBeNull();
    expect(await collection('AdminAuditLog').countDocuments({ 'target.id': ownerId })).toBe(1);
    expect(append).toHaveBeenCalledTimes(2);
    expect(effects.sendCompleteEmail).toHaveBeenCalledExactlyOnceWith('audit-retry@example.test');
  });

  it('removes project-minted grants and Slack selections of removed agents', async () => {
    const projectId = new mongoose.Types.ObjectId();
    const otherProjectId = new mongoose.Types.ObjectId();
    const orgFileId = new mongoose.Types.ObjectId();
    const orgNotebookId = new mongoose.Types.ObjectId();
    const agentId = new mongoose.Types.ObjectId();
    const orgAgentId = new mongoose.Types.ObjectId();
    const memberId = new mongoose.Types.ObjectId().toString();
    await collection('Project').insertMany([
      { _id: projectId, userId: ownerId, name: 'shared project', users: [{ userId: memberId }] },
      { _id: otherProjectId, userId: otherOwnerId, name: 'other project' },
    ]);
    const grants = [
      { userId: memberId, projectId: String(projectId) },
      { userId: memberId, projectId: String(otherProjectId) },
      { userId: memberId },
    ];
    await collection('FabFile').insertOne({
      _id: orgFileId,
      userId: otherOwnerId,
      organizationId: 'org-1',
      users: grants,
    });
    await collection(Session.modelName).insertOne({
      _id: orgNotebookId,
      userId: otherOwnerId,
      organizationId: 'org-1',
      users: grants,
    });
    await collection('Agent').insertMany([
      { _id: agentId, userId: ownerId, name: 'personal agent', deletedAt: new Date() },
      { _id: orgAgentId, userId: ownerId, organizationId: 'org-1', name: 'org agent' },
    ]);
    await collection('User').insertMany([
      { email: 'a@example.test', slackSettings: { customAgentId: String(agentId) } },
      { email: 'b@example.test', slackSettings: { customAgentId: String(orgAgentId) } },
    ]);

    await purgeAccountContent(ownerId, { logger, assertLease });
    await purgeAccountContent(ownerId, { logger, assertLease });

    expect(await collection('Project').findOne({ _id: projectId })).toBeNull();
    const survivingGrants = [{ userId: memberId, projectId: String(otherProjectId) }, { userId: memberId }];
    expect(await collection('FabFile').findOne({ _id: orgFileId })).toMatchObject({ users: survivingGrants });
    expect(await collection(Session.modelName).findOne({ _id: orgNotebookId })).toMatchObject({
      users: survivingGrants,
    });
    expect(await collection('Agent').findOne({ _id: agentId })).toBeNull();
    expect(await collection('Agent').findOne({ _id: orgAgentId })).not.toBeNull();
    expect(await collection('User').findOne({ email: 'a@example.test' })).toMatchObject({ slackSettings: {} });
    expect(await collection('User').findOne({ email: 'b@example.test' })).toMatchObject({
      slackSettings: { customAgentId: String(orgAgentId) },
    });
  });

  it('keeps the notebook and messages discoverable after storage failure, then resumes idempotently', async () => {
    const notebookId = new mongoose.Types.ObjectId();
    await collection(Session.modelName).insertOne({ _id: notebookId, userId: ownerId });
    await collection('Quest').insertOne({ sessionId: String(notebookId), images: ['retry-image'] });
    effects.deleteGenerated.mockRejectedValueOnce(new Error('object store unavailable'));

    await expect(purgeAccountContent(ownerId, { logger, assertLease })).rejects.toThrow('object store unavailable');
    expect(await collection(Session.modelName).findOne({ _id: notebookId })).not.toBeNull();
    expect(await collection('Quest').findOne({ sessionId: String(notebookId) })).not.toBeNull();

    await purgeAccountContent(ownerId, { logger, assertLease });
    await purgeAccountContent(ownerId, { logger, assertLease });
    expect(await collection(Session.modelName).findOne({ _id: notebookId })).toBeNull();
    expect(await collection('Quest').findOne({ sessionId: String(notebookId) })).toBeNull();
    expect(effects.deleteGenerated).toHaveBeenCalledTimes(2);
  });

  it('preserves generated bytes referenced by another owner and refuses an expired purge lease', async () => {
    const notebookId = new mongoose.Types.ObjectId();
    const survivingId = new mongoose.Types.ObjectId();
    await collection(Session.modelName).insertMany([
      { _id: notebookId, userId: ownerId },
      { _id: survivingId, userId: otherOwnerId },
    ]);
    await collection('Quest').insertMany([
      { sessionId: String(notebookId), images: ['shared-image'] },
      { sessionId: String(survivingId), images: ['shared-image'] },
    ]);
    assertLease.mockRejectedValueOnce(new Error('lease lost'));
    await expect(purgeAccountContent(ownerId, { logger, assertLease })).rejects.toThrow('lease lost');
    expect(await collection(Session.modelName).findOne({ _id: notebookId })).not.toBeNull();
    await purgeAccountContent(ownerId, { logger, assertLease });
    expect(effects.deleteGenerated).not.toHaveBeenCalled();
    expect(await collection('Quest').findOne({ sessionId: String(survivingId) })).not.toBeNull();
  });

  it('deletes the generation-job fallback outputs under the user and personal-workspace prefixes only', async () => {
    const personalOrgId = new mongoose.Types.ObjectId();
    await collection('Organization').insertOne({ _id: personalOrgId, userId: ownerId, personal: true });
    const sharedOrgId = new mongoose.Types.ObjectId();
    await collection('Organization').insertOne({ _id: sharedOrgId, userId: ownerId, personal: false });

    await purgeAccountContent(ownerId, { logger, assertLease });

    const prefixes = effects.deleteGeneratedPrefix.mock.calls.map(([prefix]) => prefix).sort();
    const folders = ['generated-audio', 'generated-images', 'generated-video', 'studio-render'];
    expect(prefixes).toEqual(
      folders.flatMap(folder => [`${folder}/${ownerId}/`, `${folder}/${personalOrgId}/`]).sort()
    );
    expect(prefixes.some(prefix => prefix.includes(otherOwnerId))).toBe(false);
    expect(prefixes.some(prefix => prefix.includes(String(sharedOrgId)))).toBe(false);
  });
  it('keeps the permanent purge anchor when AI cleanup fails and retries the cleanup', async () => {
    const purgeStartedAt = new Date();
    await collection('User').insertOne({
      _id: new mongoose.Types.ObjectId(ownerId),
      username: 'reporter',
      email: 'reporter@example.test',
      deletion: { purgeStartedAt },
    });
    const report = await FeedbackModel.create({ userId: ownerId, username: 'Reporter', status: FeedbackStatus.New });
    await FeedbackAiModel.create({
      feedbackId: report.id,
      inputHash: 'hash',
      model: 'test-embedding',
      vector: [1],
      similar: [],
      reportCreatedAt: report.createdAt,
      expiresAt: new Date(Date.now() + 86400000),
    });
    const failure = vi.spyOn(FeedbackAiModel, 'deleteMany').mockImplementationOnce(() => {
      throw new Error('AI cleanup failed');
    });
    try {
      await expect(purgeAccountContent(ownerId, { assertLease, logger })).rejects.toThrow('AI cleanup failed');
    } finally {
      failure.mockRestore();
    }
    const anchor: unknown = await collection('User').findOne({ _id: new mongoose.Types.ObjectId(ownerId) });
    expect(anchor).toMatchObject({ deletion: { purgeStartedAt } });
    expect(await FeedbackAiModel.countDocuments()).toBe(1);
    await purgeAccountContent(ownerId, { assertLease, logger });
    expect(await FeedbackAiModel.countDocuments()).toBe(0);
    expect(await collection('User').countDocuments({ _id: new mongoose.Types.ObjectId(ownerId) })).toBe(1);
  });

  describe('a personal lake carrying a Space grant row', () => {
    const insertLake = async () => {
      const lakeId = new mongoose.Types.ObjectId();
      await collection('DataLake').insertOne({
        _id: lakeId,
        name: 'Personal lake',
        slug: 'personal-space-lake',
        createdByUserId: ownerId,
        datalakeTag: 'datalake:personal-space-lake',
        organizationId: null,
      });
      await collection('DataLakeAccessGrant').insertOne({
        dataLakeId: String(lakeId),
        principalType: 'space',
        principalId: 'space-1',
        role: 'reader',
      });
      return lakeId;
    };

    it('purges the lake and its grant rows instead of throwing', async () => {
      const lakeId = await insertLake();

      await purgeAccountContent(ownerId, { assertLease, logger });

      expect(await collection('DataLake').countDocuments({ _id: lakeId })).toBe(0);
      expect(await collection('DataLakeAccessGrant').countDocuments({ dataLakeId: String(lakeId) })).toBe(0);
    });

    it('is still read as owned by the subject', async () => {
      const lakeId = await insertLake();

      const { ownedIds } = await new SubjectMatcher({ userId: ownerId, emails: [] }).personalLakes();

      expect([...ownedIds]).toEqual([String(lakeId)]);
    });
  });
});
