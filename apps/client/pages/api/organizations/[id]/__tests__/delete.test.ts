import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
vi.mock('@bike4mind/server-utils/utils/organizationAudit', () => ({
  recordOrganizationAuditEvent: vi.fn(),
  recordOrganizationAuditEventSafe: vi.fn(),
}));

/**
 * DELETE /api/organizations/[id] (org-groups #1172/#1219). Pins two things that were both
 * absent before this PR: the group/user adapters actually reach `deleteOrganization` (so the
 * member purge + group soft-delete happen), and the whole write is wrapped in `withTransaction`
 * so a partial failure can't leave dangling group access or an org that never deletes.
 */

const mockRefs = vi.hoisted(() => ({
  deleteHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: () => chain,
    put: () => chain,
    delete: (fn: any) => {
      mockRefs.deleteHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

// Transaction depth observed at the moment deleteOrganization is invoked. Asserting only that
// withTransaction was *called* is not enough - the delete could sit before or after an empty
// wrapper and still satisfy that. Recording the depth pins that the delete runs INSIDE the
// callback, which is the property #1219 actually needs.
const txn = vi.hoisted(() => ({ depth: 0, depthAtDelete: -1 }));

const deleteOrganization = vi.hoisted(() =>
  vi.fn(async () => {
    txn.depthAtDelete = txn.depth;
    return { revokedApiKeyIds: ['key1', 'key2'] };
  })
);
vi.mock('@bike4mind/services/organizationService/delete', () => ({ deleteOrganization }));

const organizationRepository = vi.hoisted(() => ({
  findById: vi.fn(async () => ({
    id: 'org1',
    name: 'Acme',
    userId: 'owner1',
    users: [{ userId: 'owner1' }, { userId: 'member1' }],
    adminUserIds: ['member1', 'admin2'],
  })),
}));
const rescope = vi.hoisted(() => vi.fn(async (_ids: string[], _logger?: unknown) => ({ depth: txn.depth })));
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: rescope }));
const clearReferences = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/organizations/clearDeletedOrganizationReferences', async importOriginal => {
  const original =
    await importOriginal<typeof import('@bike4mind/server-utils/organizations/clearDeletedOrganizationReferences')>();
  clearReferences.mockImplementation(original.clearDeletedOrganizationReferences);
  return { ...original, clearDeletedOrganizationReferences: clearReferences };
});
const findSlackWorkspace = vi.hoisted(() => vi.fn());
const deleteSlackWorkspace = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const clearApiPosting = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const clearAppRead = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const disableFeedbackChannels = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/admin/OrganizationModel')>()),
  organizationRepository,
}));
vi.mock('@bike4mind/database/models/infra/integrations/OrgSlackWorkspaceModel', () => ({
  orgSlackWorkspaceRepository: { findByOrganizationId: findSlackWorkspace, delete: deleteSlackWorkspace },
}));
vi.mock('@bike4mind/database/models/infra/integrations/SlackChannelConfigModel', () => ({
  slackChannelConfigRepository: {
    clearApiPostingBySlackTeamId: clearApiPosting,
    clearAppReadBySlackTeamId: clearAppRead,
  },
}));
vi.mock('@bike4mind/database/models/infra/integrations/SlackFeedbackModel', () => ({
  SlackFeedbackChannel: { updateMany: disableFeedbackChannels },
}));
const fenceWorkspace = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace', () => ({
  fenceOrgSlackWorkspace: fenceWorkspace,
}));

const groupRepository = vi.hoisted(() => ({}));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ groupRepository }));

const userApiKeyRepository = vi.hoisted(() => ({}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ userApiKeyRepository }));

const endKeyRealtimeConnections = vi.hoisted(() =>
  vi.fn(async () => {
    expect(txn.depth).toBe(0);
  })
);
vi.mock('@server/utils/adminApiKeyActions', () => ({ endKeyRealtimeConnections }));

const updateMany = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const deleteDomainClaims = vi.hoisted(() => vi.fn().mockResolvedValue(0));
const clearOrganization = vi.hoisted(() => vi.fn().mockResolvedValue(0));
const findInvites = vi.hoisted(() => vi.fn().mockResolvedValue([{ id: 'inv1' }]));
const closeInvite = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const withTransaction = vi.hoisted(() =>
  vi.fn(async (fn: any) => {
    txn.depth++;
    try {
      return await fn({ id: 'session' });
    } finally {
      txn.depth--;
    }
  })
);
const dataLakeRepository = vi.hoisted(() => ({}));
const dataLakeAccessGrantRepository = vi.hoisted(() => ({}));
const lakeConfigChangeEventRepository = vi.hoisted(() => ({}));
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/auth/UserModel')>()),
  userRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/PartnerSignupRuleModel', () => ({
  partnerSignupRuleRepository: { updateMany },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrgDomainClaimModel', () => ({
  orgDomainClaimRepository: { deleteByOrganization: deleteDomainClaims },
}));
vi.mock('@bike4mind/database/models/infra/integrations/IntegrationRequestModel', () => ({
  integrationRequestRepository: { clearOrganization },
}));
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({
  inviteRepository: { find: findInvites, closeInvite },
}));
const invalidateOfficialPostsCdn = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/services/publish/invalidateOfficialPostsCdn', () => ({ invalidateOfficialPostsCdn }));
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction,
}));
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({ dataLakeRepository }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({ dataLakeAccessGrantRepository }));
vi.mock('@bike4mind/database/models/ai/DataLakeGrantOfferModel', () => ({ dataLakeGrantOfferRepository: {} }));
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', () => ({ lakeConfigChangeEventRepository }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));

const keyPrincipal = vi.hoisted(() => ({ kind: 'api-key' }));
const lakeConfigAuditPrincipal = vi.hoisted(() => vi.fn(() => keyPrincipal as unknown));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal }));

const invalidatePartnerRuleCache = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/entitlements/partnerRules', () => ({ invalidatePartnerRuleCache }));

const findActiveSubscriptionsByOwner = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({
  subscriptionRepository: { findActiveSubscriptionsByOwner },
}));
vi.mock('@bike4mind/server-utils/auth/turnAuth', () => ({}));
const recordAdminActionFromRequest = vi.hoisted(() =>
  vi.fn(async () => {
    expect(txn.depth).toBe(1);
    return null;
  })
);
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  parseAdminActionReason: (value: unknown) => String(value),
  recordAdminActionFromRequest,
  auditBalanceCapRefusal: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/lib/subscriptions/types', () => ({
  SubscriptionOwnerType: { Organization: 'organization' },
}));

import '@pages/api/organizations/[id]/index';

describe('DELETE /api/organizations/[id]', () => {
  beforeEach(() => {
    deleteOrganization.mockClear();
    updateMany.mockClear();
    deleteDomainClaims.mockClear();
    clearOrganization.mockClear();
    findInvites.mockClear();
    closeInvite.mockClear();
    invalidateOfficialPostsCdn.mockReset();
    invalidatePartnerRuleCache.mockClear();
    withTransaction.mockClear();
    recordAdminActionFromRequest.mockClear();
    findActiveSubscriptionsByOwner.mockClear().mockResolvedValue([]);
    findSlackWorkspace.mockReset().mockResolvedValue(null);
    deleteSlackWorkspace.mockClear();
    clearApiPosting.mockClear();
    clearAppRead.mockClear();
    disableFeedbackChannels.mockClear();
    fenceWorkspace.mockClear();
    warn.mockClear();
    rescope.mockClear();
    clearReferences.mockClear();
    txn.depth = 0;
    txn.depthAtDelete = -1;
  });

  const warn = vi.fn();

  const call = () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } });
    (req as any).user = { id: 'admin1', isAdmin: true };
    (req as any).logger = { warn };
    return mockRefs.deleteHandler!(req, res);
  };

  it('rescopes the owner, members and admins once, after the transaction commits', async () => {
    await call();

    expect(rescope).toHaveBeenCalledExactlyOnceWith(['owner1', 'member1', 'admin2'], expect.anything());
    await expect(rescope.mock.results[0].value).resolves.toEqual({ depth: 0 });
  });

  it('rescopes before clearing the org references, and still rescopes when that clearing throws', async () => {
    await call();
    expect(rescope.mock.invocationCallOrder[0]).toBeLessThan(clearReferences.mock.invocationCallOrder[0]);

    rescope.mockClear();
    clearReferences.mockRejectedValueOnce(new Error('cleanup down'));
    await expect(call()).rejects.toThrow('cleanup down');
    expect(rescope).toHaveBeenCalledTimes(1);
  });

  it('does not rescope when the delete fails', async () => {
    deleteOrganization.mockRejectedValueOnce(new Error('boom'));

    await expect(call()).rejects.toThrow('boom');
    expect(rescope).not.toHaveBeenCalled();
  });

  it('runs deleteOrganization INSIDE the withTransaction callback', async () => {
    await call();

    expect(withTransaction).toHaveBeenCalledTimes(1);
    // Depth 1 at invocation time - moving the delete outside the wrapper (before or after) drops
    // this to 0, which the bare "was withTransaction called" assertion could not detect.
    expect(txn.depthAtDelete).toBe(1);
  });

  it("ends the org's linked Slack workspace and its opt-ins inside the transaction", async () => {
    const workspace = { id: 'ws1', organizationId: 'org1', slackTeamId: 'T0123ABCD' };
    findSlackWorkspace.mockResolvedValue(workspace);
    const order: string[] = [];
    fenceWorkspace.mockImplementation(async () => void order.push(`fence@${txn.depth}`));
    clearApiPosting.mockImplementation(async () => void order.push(`api@${txn.depth}`));
    clearAppRead.mockImplementation(async () => void order.push(`read@${txn.depth}`));
    deleteSlackWorkspace.mockImplementation(async () => void order.push(`delete@${txn.depth}`));

    await call();

    expect(fenceWorkspace).toHaveBeenCalledWith(workspace, { id: 'session' });
    expect(disableFeedbackChannels).toHaveBeenCalledWith(
      { workspaceId: 'ws1' },
      { $set: { enabled: false } },
      { runValidators: true }
    );
    expect(clearApiPosting).toHaveBeenCalledWith('T0123ABCD');
    expect(clearAppRead).toHaveBeenCalledWith('T0123ABCD');
    expect(deleteSlackWorkspace).toHaveBeenCalledWith('ws1');
    expect(order).toEqual(['fence@1', 'api@1', 'read@1', 'delete@1']);
  });

  it('touches no Slack state when the org has no linked workspace', async () => {
    await call();

    expect(fenceWorkspace).not.toHaveBeenCalled();
    expect(clearApiPosting).not.toHaveBeenCalled();
    expect(deleteSlackWorkspace).not.toHaveBeenCalled();
  });

  it('passes the group and user adapters through to deleteOrganization', async () => {
    await call();

    expect(deleteOrganization).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'admin1' }),
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
      expect.objectContaining({
        db: expect.objectContaining({
          organizations: organizationRepository,
          groups: groupRepository,
          users: {},
          userApiKeys: userApiKeyRepository,
        }),
      })
    );
  });

  it("ends the revoked org keys' realtime connections after the transaction commits", async () => {
    endKeyRealtimeConnections.mockClear();
    await call();

    expect(endKeyRealtimeConnections.mock.calls.map(([keyId]) => keyId)).toEqual(['key1', 'key2']);
  });

  it("passes the data-lake adapters and audit principal so members' lake grants lapse in the same transaction", async () => {
    await call();

    const passedAdapters = deleteOrganization.mock.calls[0][2];
    expect(passedAdapters.db).toEqual(
      expect.objectContaining({
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        lakeConfigChangeEvents: lakeConfigChangeEventRepository,
      })
    );
    expect(passedAdapters.auditPrincipal).toBe(keyPrincipal);
    expect(lakeConfigAuditPrincipal).toHaveBeenCalledWith(expect.objectContaining({ id: 'admin1' }), undefined);
  });

  describe('API-key scope', () => {
    const callWithKey = (scopes: string[]) => {
      const { req, res } = createMocks({ method: 'DELETE', query: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } });
      (req as any).user = { id: 'admin1', isAdmin: true };
      (req as any).logger = { warn };
      (req as any).apiKeyInfo = { keyId: 'key1', scopes };
      return mockRefs.deleteHandler!(req, res);
    };

    it('refuses a key without datalake:share with a 403 before any write', async () => {
      await expect(callWithKey(['admin:*'])).rejects.toMatchObject({ statusCode: 403 });

      expect(withTransaction).not.toHaveBeenCalled();
      expect(deleteOrganization).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('admits a key holding datalake:share', async () => {
      await callWithKey(['datalake:share']);

      expect(deleteOrganization).toHaveBeenCalledTimes(1);
    });

    it('leaves a session caller unaffected', async () => {
      await call();

      expect(deleteOrganization).toHaveBeenCalledTimes(1);
    });
  });

  it('clears the dangling partner-rule reference and invalidates the cache after deleting', async () => {
    await call();

    expect(updateMany).toHaveBeenCalledWith({ organizationId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }, { organizationId: null });
    expect(invalidatePartnerRuleCache).toHaveBeenCalledTimes(1);
  });

  it("deletes the org's domain claims after deleting", async () => {
    await call();

    expect(deleteDomainClaims).toHaveBeenCalledWith('aaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('records the team delete in the admin audit trail inside the transaction', async () => {
    await call();

    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.deleted',
        actorScope: 'organization',
        target: { kind: 'organization', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', displayName: 'Acme' },
        details: { revokedApiKeyCount: 2 },
      })
    );
  });

  it("drops the org from its members' integration requests after deleting", async () => {
    await call();

    expect(clearOrganization).toHaveBeenCalledWith('aaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('still answers the committed delete, and logs a warning, when clearing the integration requests fails', async () => {
    clearOrganization.mockRejectedValueOnce(new Error('mongo down'));
    const { req, res } = createMocks({ method: 'DELETE', query: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } });
    (req as any).user = { id: 'admin1', isAdmin: true };
    (req as any).logger = { warn };

    await mockRefs.deleteHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/aaaaaaaaaaaaaaaaaaaaaaaa.*mongo down/);
    // The step before it ran, and the failure did not undo it.
    expect(updateMany).toHaveBeenCalledWith({ organizationId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }, { organizationId: null });
    expect(invalidatePartnerRuleCache).toHaveBeenCalledTimes(1);
  });

  it("closes the deleted org's pending invites, and a failure there only logs a warning", async () => {
    await call();
    expect(findInvites).toHaveBeenCalledWith({ type: 'Organization', documentId: 'aaaaaaaaaaaaaaaaaaaaaaaa' });
    expect(closeInvite).toHaveBeenCalledWith('inv1');

    findInvites.mockRejectedValueOnce(new Error('invites down'));
    await call();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/aaaaaaaaaaaaaaaaaaaaaaaa.*invites down/);
  });

  it("purges the org's official posts from the cache only after the delete commits", async () => {
    invalidateOfficialPostsCdn.mockImplementation(async () => {
      expect(txn.depthAtDelete).toBe(1);
      expect(txn.depth).toBe(0);
    });
    await call();
    expect(invalidateOfficialPostsCdn).toHaveBeenCalledExactlyOnceWith('aaaaaaaaaaaaaaaaaaaaaaaa', expect.anything());
  });

  it('does not warn when the integration requests clear cleanly', async () => {
    await call();
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not clear the partner-rule reference if deleteOrganization throws', async () => {
    deleteOrganization.mockRejectedValueOnce(new Error('blocked'));

    await expect(call()).rejects.toThrow('blocked');
    expect(updateMany).not.toHaveBeenCalled();
    expect(invalidatePartnerRuleCache).not.toHaveBeenCalled();
    expect(deleteDomainClaims).not.toHaveBeenCalled();
    expect(clearOrganization).not.toHaveBeenCalled();
    expect(invalidateOfficialPostsCdn).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('still runs the active-subscriptions validation via canDeleteOrganization', async () => {
    await call();

    // The route's canDeleteOrganization closure is passed to the service, not invoked directly
    // here (deleteOrganization is mocked) - invoke it manually to prove the closure is wired.
    const passedAdapters = deleteOrganization.mock.calls[0][2];
    await passedAdapters.validation.canDeleteOrganization({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa' });

    expect(findActiveSubscriptionsByOwner).toHaveBeenCalledWith('organization', 'aaaaaaaaaaaaaaaaaaaaaaaa');
  });
});
