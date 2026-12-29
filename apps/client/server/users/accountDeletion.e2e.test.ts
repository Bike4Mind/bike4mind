import { SLACK_USER_LINK_PATHS } from '@bike4mind/common/slack/userLink';
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { Request } from 'express';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import {
  AuthSessionModel,
  LakeFollow,
  McpConnection as McpConnectionModel,
  McpServer,
  OAuthGrantModel,
  OAuthRefreshTokenModel,
  Organization,
  TrustedDeviceModel,
  User,
  UserApiKey,
  mcpConnectionRepository,
  oauthGrantRepository,
} from '@bike4mind/database';
import {
  ACCOUNT_DELETION_GRACE_DAYS,
  ACCOUNT_DELETION_ORG_OWNER_CODE,
  ApiKeyStatus,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  PLATFORM_MCP_OWNER,
} from '@bike4mind/common';

const h = vi.hoisted(() => ({
  cancelSubscriptions: vi.fn(),
  purgeArtifacts: vi.fn(),
  withdrawListings: vi.fn(),
  revokeGrants: vi.fn(),
  sendEmail: vi.fn(),
  sendCancelledEmail: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/billing/cancelAccountSubscriptions', () => ({
  cancelAccountSubscriptions: h.cancelSubscriptions,
}));
vi.mock('@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts', () => ({
  purgeUserPublishedArtifacts: h.purgeArtifacts,
}));
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ withdrawAuthorListings: h.withdrawListings }));
vi.mock('@bike4mind/server-utils/services/purgeDeletedUserData', async () => {
  const { User: UserModel } = await import('@bike4mind/database');
  return {
    readUserIntegrationGrants: (id: string) => UserModel.findById(id, 'googleDrive atlassianConnect').lean(),
    revokeIntegrationGrants: h.revokeGrants,
  };
});
vi.mock('@bike4mind/server-utils/users/accountDeletionEmail', () => ({
  sendAccountDeletionScheduledEmail: h.sendEmail,
  sendAccountDeletionCancelledEmail: h.sendCancelledEmail,
}));
vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: h.audit }));

import {
  cancelAccountDeletion,
  clearAccountDeletion,
  findAccountDeletionOrganizations,
  requestAccountDeletion,
  requestAdminErasure,
  scheduleAccountDeletion,
} from './accountDeletion';
import { withAccountNotPurging } from '@server/auth/withAccountNotPurging';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let db: MongoMemoryReplSet;
beforeAll(async () => {
  db = await createMongoReplSet();
  await mongoose.connect(db.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
});

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), debug: vi.fn() };

const requestFor = (userId: string, over: Record<string, unknown> = {}) =>
  ({ user: { id: userId, ...over }, logger, headers: {}, socket: {} }) as unknown as Request;

async function seedAccount() {
  const tag = Math.random().toString(36).slice(2, 10);
  const user = await User.create({
    name: 'Dev',
    username: `dev-${tag}`,
    email: `dev-${tag}@example.test`,
    password: null,
    hasUsablePassword: false,
    emailVerified: true,
    currentCredits: 0,
    tokenVersion: 3,
    blogIntegration: { apiKey: 'blog-key', baseUrl: 'https://blog.example.test' },
    slackSettings: {
      slackUserId: 'U123',
      slackTeamId: 'T123',
      slackUserToken: 'xoxp-test',
      slackUserScopes: ['reminders:write'],
      slackTeamDomain: 'acme',
      slackDisplayName: 'Alex',
      slackLinkedAt: new Date(),
      notebookNamePrefix: 'Kept Prefix',
    },
  });
  const userId = user.id as string;
  const future = new Date(Date.now() + 86_400_000);
  await AuthSessionModel.create([
    { sid: `a-${tag}`, userId, refreshTokenHash: 'h', createdVia: 'otc', lastUsedAt: new Date(), expiresAt: future },
    { sid: `b-${tag}`, userId, refreshTokenHash: 'h', createdVia: 'oauth', lastUsedAt: new Date(), expiresAt: future },
  ]);
  await UserApiKey.create({
    userId,
    name: 'k',
    keyPrefix: `b4m_${tag}`,
    keyHash: 'x',
    scopes: [],
    metadata: { createdFrom: 'dashboard' },
  });
  await OAuthGrantModel.create({ userId, clientId: `client-${tag}`, scopes: ['profile'] });
  await OAuthRefreshTokenModel.create({
    familyId: `fam-${tag}`,
    userId,
    clientId: `client-${tag}`,
    tokenHash: 'h',
    expiresAt: future,
  });
  await McpServer.create({ name: 'github', userId, enabled: true, env: [] });
  await LakeFollow.create({ userId, dataLakeId: `lake-${tag}`, source: 'user' });
  await TrustedDeviceModel.create({
    userId,
    tokenHash: `td-${tag}`,
    label: 'Laptop',
    expiresAt: future,
  });
  await mcpConnectionRepository.create({
    ownerType: 'user',
    ownerKey: userId,
    userId,
    slug: 'linear',
    displayName: 'Linear',
    urlEnc: 'enc:url',
    displayUrl: 'https://mcp.linear.app/mcp',
    urlHost: 'mcp.linear.app',
    transport: 'auto',
    auth: { kind: 'none' },
    status: 'connected',
    tools: [],
    enabled: true,
  });
  return userId;
}

describe('requestAccountDeletion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.cancelSubscriptions.mockResolvedValue({ canceled: ['sub_1'], failed: [] });
  });

  it('stamps the deletion and revokes sessions, API keys, app grants and MCP connections at once', async () => {
    const userId = await seedAccount();
    const now = new Date('2026-11-03T12:00:00.000Z');

    const result = await requestAccountDeletion(requestFor(userId), now);

    const user = await User.findById(userId).lean<{
      deletion: { scheduledFor: Date; source: string };
      tokenVersion: number;
    }>();
    expect(user!.deletion.source).toBe('self');
    expect(user!.deletion.scheduledFor.getTime() - now.getTime()).toBe(ACCOUNT_DELETION_GRACE_DAYS * 86_400_000);
    expect(user!.tokenVersion).toBe(4);
    expect(await AuthSessionModel.countDocuments({ userId, revokedAt: null })).toBe(0);
    expect(await UserApiKey.countDocuments({ userId, status: { $ne: ApiKeyStatus.DISABLED } })).toBe(0);
    expect(await OAuthGrantModel.countDocuments({ userId, revokedAt: null })).toBe(0);
    expect(await OAuthRefreshTokenModel.countDocuments({ userId, revokedAt: null })).toBe(0);
    expect(await McpServer.countDocuments({ userId })).toBe(0);
    expect(await LakeFollow.countDocuments({ userId })).toBe(0);
    expect(h.revokeGrants).toHaveBeenCalledWith(userId, expect.anything(), logger, 'deletion-pending user');

    expect(h.cancelSubscriptions).toHaveBeenCalledWith({ userId, reason: 'deletion_requested' }, logger);
    expect(result.subscriptions.canceled).toEqual(['sub_1']);
    expect(h.purgeArtifacts).toHaveBeenCalledWith(userId, { deletedBy: userId, logger });
    expect(h.withdrawListings).toHaveBeenCalledWith(userId);
    expect(h.sendEmail).toHaveBeenCalledWith(expect.stringContaining('@example.test'), user!.deletion.scheduledFor, {
      source: 'self',
    });
  });

  it('drops the trusted devices and MCP connections along with the rest of the lockdown', async () => {
    const userId = await seedAccount();
    expect(await TrustedDeviceModel.countDocuments({ userId })).toBe(1);

    await requestAccountDeletion(requestFor(userId));

    expect(await TrustedDeviceModel.countDocuments({ userId })).toBe(0);
    expect(await McpConnectionModel.countDocuments({ ownerType: 'user', ownerKey: userId })).toBe(0);
  });

  it('keeps a platform MCP connector the leaving admin set up', async () => {
    const userId = await seedAccount();
    const shared = await mcpConnectionRepository.create({
      ...PLATFORM_MCP_OWNER,
      userId,
      slug: 'docs',
      displayName: 'Docs',
      urlEnc: 'enc:url',
      displayUrl: 'https://mcp.example.com/mcp',
      urlHost: 'mcp.example.com',
      transport: 'auto',
      auth: { kind: 'none' },
      status: 'connected',
      tools: [],
      enabled: true,
    });

    await requestAccountDeletion(requestFor(userId));

    expect(await McpConnectionModel.countDocuments({ ownerType: 'user', ownerKey: userId })).toBe(0);
    expect((await mcpConnectionRepository.listPlatform()).map(connection => connection.id)).toEqual([shared.id]);
    await McpConnectionModel.deleteOne({ _id: shared.id });
  });

  it('rolls the whole lockdown back when one revoke fails, and fails the request', async () => {
    const userId = await seedAccount();
    const revoke = vi.spyOn(oauthGrantRepository, 'revoke').mockRejectedValueOnce(new Error('revoke failed'));

    await expect(requestAccountDeletion(requestFor(userId))).rejects.toThrow('revoke failed');
    revoke.mockRestore();

    const user = await User.findById(userId).lean<{ deletion?: unknown; tokenVersion: number }>();
    expect(user!.deletion).toBeUndefined();
    expect(user!.tokenVersion).toBe(3);
    expect(await AuthSessionModel.countDocuments({ userId, revokedAt: null })).toBe(2);
    expect(await UserApiKey.countDocuments({ userId, status: { $ne: ApiKeyStatus.DISABLED } })).toBe(1);
    expect(await OAuthGrantModel.countDocuments({ userId, revokedAt: null })).toBe(1);
    expect(await OAuthRefreshTokenModel.countDocuments({ userId, revokedAt: null })).toBe(1);
    expect(await McpServer.countDocuments({ userId })).toBe(1);
    expect(await McpConnectionModel.countDocuments({ ownerType: 'user', ownerKey: userId })).toBe(1);
    expect(await TrustedDeviceModel.countDocuments({ userId })).toBe(1);
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('clears the blog key and the Slack identity and token but keeps Slack preferences', async () => {
    const userId = await seedAccount();

    await requestAccountDeletion(requestFor(userId));

    const user = await User.findById(userId)
      .select('+slackSettings.slackUserToken')
      .lean<{ blogIntegration: unknown; slackSettings: Record<string, unknown> }>();
    expect(user!.blogIntegration).toBeNull();
    const kept = Object.keys(user!.slackSettings).map(key => `slackSettings.${key}`);
    expect(kept.filter(path => (SLACK_USER_LINK_PATHS as readonly string[]).includes(path))).toEqual([]);
    expect(user!.slackSettings.slackDisplayName).toBeUndefined();
    expect(user!.slackSettings.notebookNamePrefix).toBe('Kept Prefix');
  });

  it('refuses an owner of an organization with other members, listing it, and changes nothing', async () => {
    const userId = await seedAccount();
    const memberId = new mongoose.Types.ObjectId().toString();
    const org = await Organization.create({
      name: 'Acme',
      userId,
      personal: false,
      users: [{ userId: memberId, permissions: ['read'] }],
    });

    await expect(requestAccountDeletion(requestFor(userId))).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: {
        code: ACCOUNT_DELETION_ORG_OWNER_CODE,
        organizations: [{ id: org.id, name: 'Acme' }],
      },
    });
    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeUndefined();
    expect(await AuthSessionModel.countDocuments({ userId, revokedAt: null })).toBe(2);
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
  });

  it('does not let an organization the owner belongs to alone block the request', async () => {
    const userId = await seedAccount();
    await Organization.create({ name: 'Solo', userId, personal: false });

    await requestAccountDeletion(requestFor(userId));

    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeDefined();
  });

  it('refuses an owner whose only other person is a manager without a member row', async () => {
    const userId = await seedAccount();
    await Organization.create({
      name: 'Managed',
      userId,
      personal: false,
      adminUserIds: [new mongoose.Types.ObjectId().toString()],
    });

    await expect(requestAccountDeletion(requestFor(userId))).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses an owner whose only other person is a billing manager without a member row', async () => {
    const userId = await seedAccount();
    await Organization.create({
      name: 'Billed',
      userId,
      personal: false,
      billingManagerUserIds: [new mongoose.Types.ObjectId().toString()],
    });

    await expect(requestAccountDeletion(requestFor(userId))).rejects.toMatchObject({ statusCode: 409 });
  });

  it('does not let a personal workspace block the request', async () => {
    const userId = await seedAccount();
    await Organization.create({ name: 'Personal', userId });

    await requestAccountDeletion(requestFor(userId));

    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeDefined();
  });

  it('refuses a second request while one is pending', async () => {
    const userId = await seedAccount();
    await requestAccountDeletion(requestFor(userId));
    vi.clearAllMocks();
    await expect(requestAccountDeletion(requestFor(userId))).rejects.toMatchObject({ statusCode: 409 });
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
  });

  it('refuses an impersonated session', async () => {
    const userId = await seedAccount();
    await expect(requestAccountDeletion(requestFor(userId, { impersonatedBy: 'admin' }))).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});

describe('findAccountDeletionOrganizations', () => {
  it('splits owned organizations into the ones that block and the ones the purge deletes', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const memberId = new mongoose.Types.ObjectId().toString();
    const shared = await Organization.create({
      name: 'Shared',
      userId,
      personal: false,
      users: [{ userId: memberId, permissions: ['read'] }],
    });
    const solo = await Organization.create({ name: 'Solo', userId, personal: false });
    await Organization.create({ name: 'Personal', userId });

    expect(await findAccountDeletionOrganizations(userId)).toEqual({
      ownedOrganizations: [{ id: shared.id, name: 'Shared' }],
      soleOwnedOrganizations: [{ id: solo.id, name: 'Solo' }],
    });
  });
});

describe('requestAdminErasure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.cancelSubscriptions.mockResolvedValue({ canceled: [], failed: [] });
  });

  it('stamps an immediately due admin deletion on the target and locks it down without an email', async () => {
    const targetId = await seedAccount();
    const adminId = await seedAccount();
    const now = new Date('2026-11-03T12:00:00.000Z');

    const result = await requestAdminErasure(requestFor(adminId), targetId, now);

    const target = await User.findById(targetId).lean<{
      deletion: { requestedAt: Date; scheduledFor: Date; source: string; requestedBy: string };
      tokenVersion: number;
    }>();
    expect(target!.deletion.source).toBe('admin');
    expect(target!.deletion.requestedBy).toBe(adminId);
    expect(target!.deletion.requestedAt.getTime()).toBe(now.getTime());
    expect(target!.deletion.scheduledFor.getTime()).toBe(target!.deletion.requestedAt.getTime());
    expect(target!.tokenVersion).toBe(4);
    expect(result.deletion.source).toBe('admin');
    expect(await AuthSessionModel.countDocuments({ userId: targetId, revokedAt: null })).toBe(0);
    expect(await UserApiKey.countDocuments({ userId: targetId, status: { $ne: ApiKeyStatus.DISABLED } })).toBe(0);
    expect(await OAuthGrantModel.countDocuments({ userId: targetId, revokedAt: null })).toBe(0);
    expect(await OAuthRefreshTokenModel.countDocuments({ userId: targetId, revokedAt: null })).toBe(0);
    expect(await McpServer.countDocuments({ userId: targetId })).toBe(0);
    expect(await TrustedDeviceModel.countDocuments({ userId: targetId })).toBe(0);
    expect(h.cancelSubscriptions).toHaveBeenCalledWith({ userId: targetId, reason: 'deletion_requested' }, logger);
    expect(h.sendEmail).not.toHaveBeenCalled();

    const admin = await User.findById(adminId).lean<{ deletion?: unknown; tokenVersion: number }>();
    expect(admin!.deletion).toBeUndefined();
    expect(admin!.tokenVersion).toBe(3);
    expect(await AuthSessionModel.countDocuments({ userId: adminId, revokedAt: null })).toBe(2);
  });

  it('audits the request as the admin acting on the target', async () => {
    const targetId = await seedAccount();
    const adminId = await seedAccount();

    await requestAdminErasure(requestFor(adminId), targetId);

    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: targetId,
        event: 'account_deletion_requested',
        actorUserId: adminId,
        metadata: expect.objectContaining({ source: 'admin' }),
      })
    );
  });

  it('refuses when a deletion is already pending and changes nothing', async () => {
    const targetId = await seedAccount();
    const adminId = await seedAccount();
    await requestAccountDeletion(requestFor(targetId));
    const before = await User.findById(targetId).lean<{ deletion: { source: string } }>();
    vi.clearAllMocks();

    await expect(requestAdminErasure(requestFor(adminId), targetId)).rejects.toMatchObject({ statusCode: 409 });

    const after = await User.findById(targetId).lean<{ deletion: { source: string } }>();
    expect(after!.deletion).toEqual(before!.deletion);
    expect(after!.deletion.source).toBe('self');
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('refuses an owner of an organization with other members with the transfer code and changes nothing', async () => {
    const targetId = await seedAccount();
    const adminId = await seedAccount();
    const org = await Organization.create({
      name: 'Acme',
      userId: targetId,
      personal: false,
      users: [{ userId: new mongoose.Types.ObjectId().toString(), permissions: ['read'] }],
    });

    await expect(requestAdminErasure(requestFor(adminId), targetId)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: {
        code: ACCOUNT_DELETION_ORG_OWNER_CODE,
        organizations: [{ id: org.id, name: 'Acme' }],
      },
    });
    expect((await User.findById(targetId).lean<{ deletion?: unknown }>())!.deletion).toBeUndefined();
    expect(await AuthSessionModel.countDocuments({ userId: targetId, revokedAt: null })).toBe(2);
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
  });
});

describe('cancelAccountDeletion', () => {
  it('clears the scheduled purge and leaves what was revoked revoked', async () => {
    const userId = await seedAccount();
    h.cancelSubscriptions.mockResolvedValue({ canceled: [], failed: [] });
    await requestAccountDeletion(requestFor(userId));

    await cancelAccountDeletion(requestFor(userId));

    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeUndefined();
    expect(await UserApiKey.countDocuments({ userId, status: { $ne: ApiKeyStatus.DISABLED } })).toBe(0);
    expect(h.audit).toHaveBeenCalledWith(expect.anything(), { userId, event: 'account_deletion_cancelled' });
    const { email } = (await User.findById(userId).lean<{ email: string }>())!;
    expect(h.sendCancelledEmail).toHaveBeenCalledWith(email);
  });

  it('still cancels when the cancelled email fails', async () => {
    const userId = await seedAccount();
    h.cancelSubscriptions.mockResolvedValue({ canceled: [], failed: [] });
    await requestAccountDeletion(requestFor(userId));
    h.sendCancelledEmail.mockRejectedValueOnce(new Error('mail down'));

    await cancelAccountDeletion(requestFor(userId));

    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('deletion-cancelled email'));
  });

  it('refuses cancellation after irreversible cleanup starts, including between retries', async () => {
    const userId = await seedAccount();
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          deletion: { requestedAt: new Date(), scheduledFor: new Date(), source: 'self', purgeStartedAt: new Date() },
        },
      }
    );
    h.sendCancelledEmail.mockClear();

    await expect(cancelAccountDeletion(requestFor(userId))).rejects.toMatchObject({ statusCode: 409 });
    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeDefined();
    expect(h.sendCancelledEmail).not.toHaveBeenCalled();
  });

  it('does not insert authentication records after the purge claim commits', async () => {
    const userId = await seedAccount();
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          deletion: { requestedAt: new Date(), scheduledFor: new Date(), source: 'self', purgeStartedAt: new Date() },
        },
      }
    );
    const before = await AuthSessionModel.countDocuments({ userId });
    const insertSession = () =>
      AuthSessionModel.create({
        sid: `purging-${userId}`,
        userId,
        refreshTokenHash: 'hash',
        createdVia: 'otc',
        lastUsedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });

    await expect(withAccountNotPurging(userId, insertSession)).rejects.toMatchObject({ statusCode: 403 });
    expect(await AuthSessionModel.countDocuments({ userId })).toBe(before);
  });

  it('refuses self-cancellation of an admin erasure and keeps the deletion', async () => {
    const userId = await seedAccount();
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          deletion: { requestedAt: new Date(), scheduledFor: new Date(), source: 'admin', requestedBy: 'admin-1' },
        },
      }
    );
    h.sendCancelledEmail.mockClear();

    await expect(cancelAccountDeletion(requestFor(userId))).rejects.toMatchObject({ statusCode: 409 });
    const kept = await User.findById(userId).lean<{ deletion?: { source: string } }>();
    expect(kept!.deletion?.source).toBe('admin');
    expect(h.sendCancelledEmail).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalledWith(expect.anything(), { userId, event: 'account_deletion_cancelled' });
  });

  it('answers 404 when nothing is pending, and sends no email', async () => {
    const userId = await seedAccount();
    h.sendCancelledEmail.mockClear();
    await expect(cancelAccountDeletion(requestFor(userId))).rejects.toMatchObject({ statusCode: 404 });
    expect(h.sendCancelledEmail).not.toHaveBeenCalled();
  });
});

describe('support-scheduled deletion', () => {
  const received = new Date('2026-10-01T00:00:00Z');

  it('stamps source support with the received date, grace from now, and the same lockdown', async () => {
    const userId = await seedAccount();
    const recordInTransaction = vi.fn();
    const before = Date.now();

    const result = await scheduleAccountDeletion(requestFor('admin-1'), {
      userId,
      source: 'support',
      requestedAt: received,
      actorUserId: 'admin-1',
      recordInTransaction,
    });

    const user = await User.findById(userId).lean<{ deletion: Record<string, Date | string>; tokenVersion: number }>();
    expect(user!.deletion.source).toBe('support');
    expect(user!.deletion.requestedAt).toEqual(received);
    const graceMs = ACCOUNT_DELETION_GRACE_DAYS * 86_400_000;
    expect((user!.deletion.scheduledFor as Date).getTime()).toBeGreaterThanOrEqual(before + graceMs);
    expect((user!.deletion.scheduledFor as Date).getTime()).toBeLessThanOrEqual(Date.now() + graceMs);
    expect(user!.tokenVersion).toBe(4);
    expect(await UserApiKey.countDocuments({ userId, status: { $ne: ApiKeyStatus.DISABLED } })).toBe(0);
    expect(await McpServer.countDocuments({ userId })).toBe(0);
    expect(recordInTransaction).toHaveBeenCalledWith(result.deletion);
    expect(h.sendEmail).toHaveBeenCalledWith(expect.stringContaining('@example.test'), result.deletion.scheduledFor, {
      source: 'support',
    });
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId,
        actorUserId: 'admin-1',
        event: 'account_deletion_requested',
        metadata: expect.objectContaining({ source: 'support' }),
      })
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId, actorUserId: 'admin-1', event: 'session_revoked' })
    );
  });

  it('refuses a support schedule for an owner of a shared organization with support wording', async () => {
    const userId = await seedAccount();
    await Organization.create({
      name: 'Acme',
      userId,
      personal: false,
      users: [{ userId: new mongoose.Types.ObjectId().toString(), permissions: ['read'] }],
    });

    await expect(
      scheduleAccountDeletion(requestFor('admin-1'), { userId, source: 'support', requestedAt: received })
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Transfer ownership of the organizations this user shares with other people before scheduling deletion.',
    });
  });

  it('refuses an admin erasure of the platform lakes system user, in any id spelling, and stamps nothing', async () => {
    h.cancelSubscriptions.mockClear();
    await User.updateOne(
      { _id: PLATFORM_LAKES_SYSTEM_USER_ID },
      {
        $setOnInsert: {
          name: 'Platform Lakes System',
          username: 'platform-lakes-system',
          email: 'platform-lakes@example.test',
          isSystem: true,
        },
      },
      { upsert: true }
    );
    for (const id of [PLATFORM_LAKES_SYSTEM_USER_ID, PLATFORM_LAKES_SYSTEM_USER_ID.toUpperCase()]) {
      await expect(requestAdminErasure(requestFor('admin-1'), id)).rejects.toMatchObject({ statusCode: 403 });
    }
    const principal = await User.findById(PLATFORM_LAKES_SYSTEM_USER_ID).lean<{ deletion?: unknown }>();
    expect(principal!.deletion ?? null).toBeNull();
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
  });

  it('refuses to schedule the platform lakes system user, even for support', async () => {
    await expect(
      scheduleAccountDeletion(requestFor('admin-1'), {
        userId: PLATFORM_LAKES_SYSTEM_USER_ID,
        source: 'support',
        requestedAt: received,
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('stamps nothing when the in-transaction admin audit write fails', async () => {
    const userId = await seedAccount();
    h.sendEmail.mockClear();

    await expect(
      scheduleAccountDeletion(requestFor('admin-1'), {
        userId,
        source: 'support',
        requestedAt: received,
        recordInTransaction: async () => {
          throw new Error('audit down');
        },
      })
    ).rejects.toThrow('audit down');

    const user = await User.findById(userId).lean<{ deletion?: unknown; tokenVersion: number }>();
    expect(user!.deletion).toBeUndefined();
    expect(user!.tokenVersion).toBe(3);
    expect(await UserApiKey.countDocuments({ userId, status: { $ne: ApiKeyStatus.DISABLED } })).toBe(1);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('clears a pending deletion on behalf of the user, and keeps it when the audit write fails', async () => {
    const userId = await seedAccount();
    h.cancelSubscriptions.mockResolvedValue({ canceled: [], failed: [] });
    await scheduleAccountDeletion(requestFor('admin-1'), { userId, source: 'support', requestedAt: received });
    h.sendCancelledEmail.mockClear();

    await expect(
      clearAccountDeletion(requestFor('admin-1'), {
        userId,
        recordInTransaction: async () => {
          throw new Error('audit down');
        },
      })
    ).rejects.toThrow('audit down');
    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeDefined();
    expect(h.sendCancelledEmail).not.toHaveBeenCalled();

    const recordInTransaction = vi.fn();
    await clearAccountDeletion(requestFor('admin-1'), { userId, actorUserId: 'admin-1', recordInTransaction });

    expect((await User.findById(userId).lean<{ deletion?: unknown }>())!.deletion).toBeUndefined();
    expect(recordInTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'support', requestedAt: received })
    );
    expect(h.sendCancelledEmail).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId, actorUserId: 'admin-1', event: 'account_deletion_cancelled' })
    );
  });

  it('answers 404 when nothing is pending', async () => {
    const userId = await seedAccount();
    await expect(clearAccountDeletion(requestFor('admin-1'), { userId })).rejects.toMatchObject({ statusCode: 404 });
  });
});
