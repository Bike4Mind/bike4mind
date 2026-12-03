import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPError } from '@bike4mind/common';

const m = vi.hoisted(() => ({
  repo: {
    findById: vi.fn(),
    claim: vi.fn(),
    settle: vi.fn(),
    decline: vi.fn(),
    withdraw: vi.fn(),
    expireIfDue: vi.fn(),
  },
  findUser: vi.fn(),
  validateById: vi.fn(),
  accessAllowed: vi.fn(),
  withholdAdminRole: vi.fn(),
  assertOutbound: vi.fn(),
  refund: vi.fn(),
  updatePublishedPage: vi.fn(),
  deletePublishedPage: vi.fn(),
  createShareLink: vi.fn(),
  finalizeBundle: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  User: { findById: m.findUser },
  mcpConfirmationRepository: m.repo,
}));
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: {} }));
vi.mock('@bike4mind/services', () => ({ userApiKeyService: { validateUserApiKeyById: m.validateById } }));
vi.mock('@bike4mind/server-utils/auth/apiKeyAdminScope', () => ({
  apiKeyGrantsAdmin: () => false,
  withholdAdminRole: m.withholdAdminRole,
}));
vi.mock('@bike4mind/server-utils/auth/assertAccountStateUsable', () => ({ assertAccountStateUsable: vi.fn() }));
vi.mock('@bike4mind/server-utils/auth/adminRoles', () => ({ resolveRoleAdminPermissions: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({ isApiKeyAccessAllowed: m.accessAllowed }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: m.assertOutbound }));
vi.mock('@server/billing/apiKeyBillingOrg', () => ({ apiKeyBillingOrgId: () => 'org-of-key' }));
vi.mock('@server/artifacts/publishStoredArtifactHelpers', () => ({ loadArtifactForPublish: vi.fn() }));
vi.mock('@server/publish/v1PublishedPageRoute', () => ({ toBundlePublisher: (u: unknown) => u }));
vi.mock('./annotations', () => ({ createAnnotation: vi.fn() }));
vi.mock('./managePublishedPages', () => ({
  updatePublishedPage: m.updatePublishedPage,
  deletePublishedPage: m.deletePublishedPage,
}));
vi.mock('./publishBundle', () => ({ finalizeBundle: m.finalizeBundle }));
vi.mock('./publishRateLimit', () => ({ refundPublishAction: m.refund }));
vi.mock('./publishStoredArtifact', () => ({
  publishStoredArtifact: vi.fn(),
  republishStoredArtifact: vi.fn(),
  unpublishStoredArtifact: vi.fn(),
}));
vi.mock('./resolvePublishFileSource', () => ({ buildPublishFileSourceResolver: vi.fn() }));
vi.mock('./restorePublishedVersion', () => ({ restorePublishedVersion: vi.fn() }));
vi.mock('./shareLinks', () => ({ createShareLink: m.createShareLink }));

import {
  approveMcpConfirmation,
  denyMcpConfirmation,
  loadMcpConfirmation,
  withdrawMcpConfirmation,
} from './executeMcpConfirmation';

const ID = '6f1c2a9e-3b7d-4c1e-9a0f-2d5b8e7c4a11';
const OWNER = 'owner-1';
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as never;
const FROZEN = { params: { patch: { visibility: 'public' } }, before: { visibility: 'private' } };

type Row = Record<string, unknown>;
const row = (over: Row = {}): Row => ({
  _id: ID,
  userId: OWNER,
  credentialKeyId: 'key-1',
  operation: 'updateSettings',
  publicId: 'pg1',
  frozen: FROZEN,
  summary: { to: 'public' },
  allowanceActionId: 'action-1',
  status: 'pending',
  result: null,
  error: null,
  expiresAt: new Date(Date.now() + 60_000),
  ...over,
});

const ownerUser = { id: OWNER, isAdmin: false };
const freshKey = {
  isValid: true,
  keyId: 'key-1',
  userId: OWNER,
  scopes: ['artifacts:publish'],
  exposureCeiling: 'private',
};

/** Makes findById return each row in turn, then the last one forever. */
function rows(...docs: Row[]) {
  let i = 0;
  m.repo.findById.mockImplementation(async () => docs[Math.min(i++, docs.length - 1)]);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.findUser.mockResolvedValue(ownerUser);
  m.validateById.mockResolvedValue(freshKey);
  m.accessAllowed.mockResolvedValue(true);
  m.assertOutbound.mockResolvedValue(undefined);
  m.refund.mockResolvedValue(undefined);
  m.updatePublishedPage.mockResolvedValue(undefined);
});

describe('approveMcpConfirmation', () => {
  it('replays the action once, as the key that asked for it', async () => {
    rows(row(), row({ status: 'approved', result: { public_id: 'pg1' } }));
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));

    const settled = await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.claim).toHaveBeenCalledWith(ID, OWNER);
    expect(m.validateById).toHaveBeenCalledWith('key-1', expect.anything(), { recordUse: false });
    expect(m.updatePublishedPage).toHaveBeenCalledTimes(1);
    expect(m.updatePublishedPage).toHaveBeenCalledWith({
      user: ownerUser,
      logger,
      publicId: 'pg1',
      patch: FROZEN.params.patch,
      credential: {
        billingOrganizationId: 'org-of-key',
        keyId: 'key-1',
        exposureCeiling: 'private',
        confirmation: { id: ID, operation: 'updateSettings', frozen: FROZEN },
      },
    });
    expect(m.withholdAdminRole).toHaveBeenCalledWith(ownerUser);
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'approved', result: { public_id: 'pg1' } });
    expect(m.refund).not.toHaveBeenCalled();
    expect(settled.status).toBe('approved');
  });

  it('answers an action already decided with 409 action_already_resolved, running nothing', async () => {
    rows(row(), row({ status: 'approved' }));
    m.repo.claim.mockResolvedValue(null);

    await expect(approveMcpConfirmation(ID, OWNER, logger)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: expect.objectContaining({ errorCode: 'action_already_resolved' }),
    });
    expect(m.updatePublishedPage).not.toHaveBeenCalled();
    expect(m.repo.settle).not.toHaveBeenCalled();
  });

  it("hides another user's action as a 404", async () => {
    rows(row());

    await expect(approveMcpConfirmation(ID, 'someone-else', logger)).rejects.toMatchObject({ statusCode: 404 });
    expect(m.repo.claim).not.toHaveBeenCalled();
  });

  it('expires a lapsed action, refunds its allowance once, and refuses it with 409 action_expired', async () => {
    const lapsed = row({ expiresAt: new Date(Date.now() - 1) });
    rows(lapsed, row({ status: 'expired' }));
    m.repo.expireIfDue.mockResolvedValue(row({ status: 'expired' }));
    m.repo.claim.mockResolvedValue(null);

    await expect(approveMcpConfirmation(ID, OWNER, logger)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: expect.objectContaining({ errorCode: 'action_expired' }),
    });
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
    expect(m.updatePublishedPage).not.toHaveBeenCalled();
  });

  it('does not refund an expiry another caller already recorded', async () => {
    rows(row({ expiresAt: new Date(Date.now() - 1) }), row({ status: 'expired' }));
    m.repo.expireIfDue.mockResolvedValue(null);

    const doc = await loadMcpConfirmation(ID, { userId: OWNER });

    expect(doc.status).toBe('expired');
    expect(m.refund).not.toHaveBeenCalled();
  });

  it('fails the action with credential_revoked when the key no longer validates, and refunds', async () => {
    rows(row(), row({ status: 'failed', error: 'credential_revoked' }));
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.validateById.mockResolvedValue({ isValid: false });

    const settled = await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.updatePublishedPage).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', error: 'credential_revoked' });
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(settled.status).toBe('failed');
  });

  it('fails the action with credential_revoked when the key lost artifacts:publish', async () => {
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['files:read'] });

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.updatePublishedPage).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', error: 'credential_revoked' });
  });

  it('records the service refusal code when policy changed since the action was frozen, and refunds', async () => {
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.updatePublishedPage.mockRejectedValue(
      new HTTPError(403, 'Your organization does not allow public links', { errorCode: 'public_sharing_blocked' })
    );

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', error: 'public_sharing_blocked' });
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });

  it('records an unexpected failure without leaking its message', async () => {
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.updatePublishedPage.mockRejectedValue(new Error('db password in here'));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', error: 'The action failed' });
  });
});

describe('denyMcpConfirmation', () => {
  it('declines the action and refunds its allowance exactly once', async () => {
    rows(row());
    m.repo.decline.mockResolvedValue(row({ status: 'declined' }));

    const doc = await denyMcpConfirmation(ID, OWNER);

    expect(m.repo.decline).toHaveBeenCalledWith(ID, OWNER);
    expect(doc.status).toBe('declined');
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
    expect(m.updatePublishedPage).not.toHaveBeenCalled();
  });

  it('refuses an action already decided with 409 and refunds nothing', async () => {
    rows(row(), row({ status: 'approved' }));
    m.repo.decline.mockResolvedValue(null);

    await expect(denyMcpConfirmation(ID, OWNER)).rejects.toMatchObject({ statusCode: 409 });
    expect(m.refund).not.toHaveBeenCalled();
  });
});

describe('withdrawMcpConfirmation', () => {
  it('withdraws for the key that asked for it', async () => {
    rows(row());
    m.repo.withdraw.mockResolvedValue(row({ status: 'withdrawn' }));

    const doc = await withdrawMcpConfirmation(ID, { credentialKeyId: 'key-1' });

    expect(m.repo.withdraw).toHaveBeenCalledWith(ID, { credentialKeyId: 'key-1' });
    expect(doc.status).toBe('withdrawn');
    expect(m.refund).toHaveBeenCalledTimes(1);
  });

  it('withdraws for the owner', async () => {
    rows(row());
    m.repo.withdraw.mockResolvedValue(row({ status: 'withdrawn' }));

    await withdrawMcpConfirmation(ID, { userId: OWNER });

    expect(m.repo.withdraw).toHaveBeenCalledWith(ID, { userId: OWNER });
  });

  it('hides the action from another key as a 404', async () => {
    rows(row());

    await expect(withdrawMcpConfirmation(ID, { credentialKeyId: 'key-2' })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(m.repo.withdraw).not.toHaveBeenCalled();
  });
});
