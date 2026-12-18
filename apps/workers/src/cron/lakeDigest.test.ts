import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(),
  runLakeDigest: vi.fn(),
  emitMetrics: vi.fn(),
  connectDB: vi.fn(),
  findMembershipOrgIds: vi.fn(),
  findIdsWithAdminRights: vi.fn(),
  getUserEntitlements: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@aws-sdk/client-cloudwatch', () => ({ StandardUnit: { Count: 'Count' } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://x/%STAGE%' } }));
vi.mock('@bike4mind/server-utils/utils/mailer/queuedMailer', () => ({ queuedMailer: {} }));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitMetrics: h.emitMetrics }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ isFeatureEnabled: h.isFeatureEnabled }));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements: h.getUserEntitlements }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeDigestUnsubscribeToken', () => ({
  signLakeDigestUnsubscribeToken: vi.fn(),
}));
vi.mock('@bike4mind/services', () => ({ dataLakeService: { runLakeDigest: h.runLakeDigest } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: h.connectDB,
  adminSettingsRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeProposalRepository: {},
  dataLakeRepository: {},
  dataLakeResearchRunRepository: {},
  emailPreferencesRepository: {},
  fabFileRepository: {},
  lakeConfigChangeEventRepository: {},
  lakeDigestClaimRepository: {},
  lakeDigestSubscriptionRepository: {},
  lakeMembershipChangeEventRepository: {},
  userRepository: {},
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findMembershipOrgIds: h.findMembershipOrgIds,
    findIdsWithAdminRights: h.findIdsWithAdminRights,
  },
}));

vi.mock('@bike4mind/server-utils/dataLakes/lakeSpaceMembership', () => ({
  liveSpaceIdsForUser: async () => [],
}));

import { handler, runLakeDigestJob } from './lakeDigest';

const summary = { users: 3, sent: 2, skipped: 0, failed: 1, deferred: 0, sections: 4 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('APP_URL', 'https://app.example.test');
  h.isFeatureEnabled.mockResolvedValue(true);
  h.runLakeDigest.mockResolvedValue(summary);
});

describe('runLakeDigestJob', () => {
  it.each(['EnableLakeDigest', 'EnableDataLakes'])('does nothing when %s is off', async flag => {
    h.isFeatureEnabled.mockImplementation(async (name: string) => name !== flag);
    await expect(runLakeDigestJob()).resolves.toEqual({ disabled: true });
    expect(h.runLakeDigest).not.toHaveBeenCalled();
    expect(h.emitMetrics).not.toHaveBeenCalled();
  });

  it('builds the recipient access context as a member, even for a platform admin', async () => {
    h.findMembershipOrgIds.mockResolvedValue(['org1']);
    h.findIdsWithAdminRights.mockResolvedValue(['org2']);
    h.getUserEntitlements.mockResolvedValue(['key1']);
    await runLakeDigestJob();
    const { buildAccessContext } = h.runLakeDigest.mock.calls[0][0];
    const ctx = await buildAccessContext({
      id: 'u1',
      email: 'u1@example.test',
      isAdmin: true,
      tags: [],
      lastCreditsPurchasedAt: undefined,
      serviceAccountOrganizationId: undefined,
    });
    expect(ctx).toMatchObject({
      userId: 'u1',
      isAdmin: false,
      organizationIds: ['org1'],
      entitlementKeys: ['key1'],
      administeredOrgIds: ['org2'],
    });
  });

  it('emits sent, skipped and failed counts as the run-outcome metric', async () => {
    await runLakeDigestJob();
    const [namespace, metrics] = h.emitMetrics.mock.calls[0];
    expect(namespace).toBe('Lumina5/LakeDigest');
    expect(metrics.map((m: { name: string; value: number }) => [m.name, m.value])).toEqual([
      ['Sent', 2],
      ['Skipped', 0],
      ['Failed', 1],
    ]);
  });

  it('emits nothing when metrics are off, as on self-host', async () => {
    await runLakeDigestJob({ emitMetrics: false });
    expect(h.emitMetrics).not.toHaveBeenCalled();
  });

  it('refuses to run without APP_URL, since the links would be broken', async () => {
    vi.stubEnv('APP_URL', '');
    await expect(runLakeDigestJob()).rejects.toThrow('APP_URL');
    expect(h.runLakeDigest).not.toHaveBeenCalled();
  });

  it('handler connects to the stage database first', async () => {
    await handler();
    expect(h.connectDB).toHaveBeenCalledWith('mongodb://x/test');
  });
});
