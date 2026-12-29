import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordFeatureUsed: vi.fn() }));
import { ACCOUNT_TRUST_REQUIRED_ERROR_CODE, ApiKeyScope, ConflictError, HTTPError } from '@bike4mind/common';
import { MCP_CONFIRMATION_OPERATIONS } from '@bike4mind/database/models/content/McpConfirmationModel';

const m = vi.hoisted(() => ({
  repo: {
    findById: vi.fn(),
    claim: vi.fn(),
    settle: vi.fn(),
    decline: vi.fn(),
    withdraw: vi.fn(),
    expireIfDue: vi.fn(),
    failIfStuck: vi.fn(),
    allowanceInUse: vi.fn(),
  },
  findUser: vi.fn(),
  validateById: vi.fn(),
  accessTier: vi.fn(),
  withholdAdminRole: vi.fn(),
  assertOutbound: vi.fn(),
  refund: vi.fn(),
  updatePublishedPage: vi.fn(),
  deletePublishedPage: vi.fn(),
  createShareLink: vi.fn(),
  finalizeBundle: vi.fn(),
  publishStoredArtifact: vi.fn(),
  republishStoredArtifact: vi.fn(),
  unpublishStoredArtifact: vi.fn(),
  loadArtifactForPublish: vi.fn(),
  resolveFileSource: vi.fn(),
  buildResolver: vi.fn(),
  restorePublishedVersion: vi.fn(),
  createAnnotation: vi.fn(),
  updateAnnotation: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
  deleteOwnSession: vi.fn(),
  replayAgentRun: vi.fn(),
  assertAiAccess: vi.fn(),
  untrustedLimits: vi.fn(),
  assertFunctionsEnabled: vi.fn(),
  deleteCallableFunction: vi.fn(),
  replayLakeFile: vi.fn(),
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
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({ resolveApiKeyAccessTier: m.accessTier }));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({ resolveUntrustedKeyLimits: m.untrustedLimits }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({ getMetadata: m.headObject, delete: m.deleteObject }),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: m.assertOutbound }));
vi.mock('@server/billing/apiKeyBillingOrg', () => ({ apiKeyBillingOrgId: () => 'org-of-key' }));
vi.mock('@server/artifacts/publishStoredArtifactHelpers', () => ({ loadArtifactForPublish: m.loadArtifactForPublish }));
vi.mock('@server/publish/v1PublishedPageRoute', () => ({ toBundlePublisher: (u: unknown) => u }));
vi.mock('@bike4mind/server-utils/auth/ability', () => ({ default: (user: unknown) => ({ abilityFor: user }) }));
vi.mock('@server/sessions/deleteOwnSession', () => ({ deleteOwnSession: m.deleteOwnSession }));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({ assertAiAccessAllowed: m.assertAiAccess }));
vi.mock('./agentRunConfirmation', () => ({ replayAgentRunConfirmation: m.replayAgentRun }));
vi.mock('@server/callableFunctions/publicFunctions', () => ({ assertFunctionsEnabled: m.assertFunctionsEnabled }));
vi.mock('@bike4mind/server-utils/callableFunctions/registry', () => ({
  deleteCallableFunction: m.deleteCallableFunction,
}));
vi.mock('./lakeFileConfirmation', () => ({ replayLakeFileConfirmation: m.replayLakeFile }));
vi.mock('./annotations', () => ({ createAnnotation: m.createAnnotation, updateAnnotation: m.updateAnnotation }));
vi.mock('./managePublishedPages', () => ({
  updatePublishedPage: m.updatePublishedPage,
  deletePublishedPage: m.deletePublishedPage,
}));
vi.mock('./publishBundle', () => ({ finalizeBundle: m.finalizeBundle }));
vi.mock('./publishRateLimit', () => ({ refundPublishAction: m.refund }));
vi.mock('./publishStoredArtifact', () => ({
  publishStoredArtifact: m.publishStoredArtifact,
  republishStoredArtifact: m.republishStoredArtifact,
  unpublishStoredArtifact: m.unpublishStoredArtifact,
}));
vi.mock('./resolvePublishFileSource', () => ({ buildPublishFileSourceResolver: m.buildResolver }));
vi.mock('./restorePublishedVersion', () => ({ restorePublishedVersion: m.restorePublishedVersion }));
vi.mock('./shareLinks', () => ({
  createShareLink: m.createShareLink,
  absoluteShareLinkUrl: (path: string) => `https://app.test${path}`,
}));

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
const keyAccess = (keyId = 'key-1', scopes: ApiKeyScope[] = [ApiKeyScope.ARTIFACTS_PUBLISH]) => ({
  apiKeyInfo: { keyId, scopes, explicitScopeOnly: true },
});

/** Makes findById return each row in turn, then the last one forever. */
function rows(...docs: Row[]) {
  let i = 0;
  m.repo.findById.mockImplementation(async () => docs[Math.min(i++, docs.length - 1)]);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.findUser.mockResolvedValue(ownerUser);
  m.validateById.mockResolvedValue(freshKey);
  m.accessTier.mockResolvedValue('full');
  m.untrustedLimits.mockResolvedValue({ rateLimit: {}, ownerUntrusted: false });
  m.assertOutbound.mockResolvedValue(undefined);
  m.refund.mockResolvedValue(undefined);
  m.updatePublishedPage.mockResolvedValue(undefined);
  m.repo.allowanceInUse.mockResolvedValue(false);
  m.headObject.mockResolvedValue({ size: 1 });
  m.deleteObject.mockResolvedValue(undefined);
  m.repo.failIfStuck.mockResolvedValue(null);
  m.buildResolver.mockReturnValue(m.resolveFileSource);
  m.loadArtifactForPublish.mockResolvedValue({ artifact: { id: 'art-1' }, content: 'html' });
});

const credentialFor = (operation: string, frozen: Row) => ({
  billingOrganizationId: 'org-of-key',
  keyId: 'key-1',
  exposureCeiling: 'private',
  confirmation: { id: ID, operation, frozen },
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

  it('judges key trust on the owner before the admin role is withheld, as apiKeyAuth does', async () => {
    const admin = { id: OWNER, isAdmin: true };
    m.findUser.mockResolvedValue(admin);
    m.withholdAdminRole.mockImplementationOnce((user: { isAdmin: boolean }) => {
      user.isAdmin = false;
    });
    let adminAtTrustCheck: boolean | undefined;
    m.untrustedLimits.mockImplementationOnce(async (user: { isAdmin: boolean }) => {
      adminAtTrustCheck = user.isAdmin;
      return { rateLimit: {}, ownerUntrusted: false };
    });
    rows(row(), row({ status: 'approved', result: { public_id: 'pg1' } }));
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(adminAtTrustCheck).toBe(true);
    expect(m.withholdAdminRole).toHaveBeenCalledWith(admin);
    expect(admin.isAdmin).toBe(false);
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

  it('answers an action that lapsed between load and claim with 409 action_expired', async () => {
    rows(row(), row());
    m.repo.claim.mockResolvedValue(null);

    await expect(approveMcpConfirmation(ID, OWNER, logger)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: expect.objectContaining({ errorCode: 'action_expired' }),
    });
    expect(m.updatePublishedPage).not.toHaveBeenCalled();
  });

  it('replays a non-spending-tier key on its narrowed grant, at a private ceiling', async () => {
    m.accessTier.mockResolvedValue('nonSpending');
    m.validateById.mockResolvedValue({
      ...freshKey,
      scopes: ['artifacts:publish', 'ai:chat'],
      exposureCeiling: 'public',
      explicitScopeOnly: true,
    });
    rows(row(), row({ status: 'approved', result: { public_id: 'pg1' } }));
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));

    const settled = await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.accessTier).toHaveBeenCalledWith(ownerUser, expect.objectContaining({ explicitScopeOnly: true }));
    expect(m.updatePublishedPage).toHaveBeenCalledWith(
      expect.objectContaining({ credential: expect.objectContaining({ exposureCeiling: 'private' }) })
    );
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'approved', result: { public_id: 'pg1' } });
    expect(settled.status).toBe('approved');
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
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(settled.status).toBe('failed');
  });

  it('fails the action with credential_revoked when the key lost artifacts:publish', async () => {
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['files:read'] });

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.updatePublishedPage).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
  });

  it('records the service refusal code when policy changed since the action was frozen, and refunds', async () => {
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.updatePublishedPage.mockRejectedValue(
      new HTTPError(403, 'Your organization does not allow public links', { errorCode: 'public_sharing_blocked' })
    );

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(ID, {
      status: 'failed',
      errorCode: 'public_sharing_blocked',
      error: 'Your organization does not allow public links',
    });
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });

  it('records an unexpected failure without leaking its message', async () => {
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.updatePublishedPage.mockRejectedValue(new Error('db password in here'));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', errorCode: null, error: 'The action failed' });
  });

  const OPS: [string, Row, () => unknown, Row, Row, (() => void)?][] = [
    [
      'finalize',
      { params: { draftId: 'draft-1' } },
      () => m.finalizeBundle,
      { user: ownerUser, logger, draftId: 'draft-1', resolveFileSource: m.resolveFileSource },
      { public_id: 'pg-new' },
      () =>
        expect(m.buildResolver).toHaveBeenCalledWith({
          user: ownerUser,
          logger,
          apiKeyInfo: { keyId: 'key-1', scopes: freshKey.scopes, exposureCeiling: 'private', ownerUntrusted: false },
        }),
    ],
    [
      'publishStored',
      { params: { artifactId: 'art-1', slug: 'notes', visibility: 'public', accessGate: null } },
      () => m.publishStoredArtifact,
      {
        user: ownerUser,
        artifact: { id: 'art-1' },
        content: 'html',
        logger,
        slug: 'notes',
        visibility: 'public',
        accessGate: undefined,
      },
      { public_id: 'pg-new' },
      () => expect(m.loadArtifactForPublish).toHaveBeenCalledWith(OWNER, 'art-1'),
    ],
    [
      'republishStored',
      { params: { artifactId: 'art-1', publicId: 'pg-1' } },
      () => m.republishStoredArtifact,
      { user: ownerUser, artifact: { id: 'art-1' }, content: 'html', logger, publicId: 'pg-1' },
      { public_id: 'pg-new' },
      () => expect(m.loadArtifactForPublish).toHaveBeenCalledWith(OWNER, 'art-1'),
    ],
    [
      'updateSettings',
      { params: { patch: { visibility: 'public' } } },
      () => m.updatePublishedPage,
      { user: ownerUser, logger, publicId: 'pg1', patch: { visibility: 'public' } },
      { public_id: 'pg1' },
    ],
    [
      'createShareLink',
      { params: { regenerate: true, additional: false, expiresAt: '2030-01-01T00:00:00.000Z' } },
      () => m.createShareLink,
      {
        user: ownerUser,
        logger,
        publicId: 'pg1',
        regenerate: true,
        additional: false,
        expiresAt: '2030-01-01T00:00:00.000Z',
      },
      { public_id: 'pg1', share_link_id: 'link-1', share_url: 'https://app.test/s/x' },
    ],
    [
      'restore',
      { params: { sha: 'sha-old' } },
      () => m.restorePublishedVersion,
      { user: ownerUser, logger, publicId: 'pg1', sha: 'sha-old' },
      { public_id: 'pg1' },
    ],
    [
      'unpublish',
      { params: {} },
      () => m.deletePublishedPage,
      { user: ownerUser, logger, publicId: 'pg1' },
      { public_id: 'pg1' },
    ],
    [
      'unpublishStored',
      { params: { artifactId: 'art-1' } },
      () => m.unpublishStoredArtifact,
      { user: ownerUser, artifactId: 'art-1', logger },
      { public_id: 'pg1' },
    ],
    [
      'createComment',
      { params: { input: { body: 'hi' } } },
      () => m.createAnnotation,
      { user: ownerUser, logger, publicId: 'pg1', input: { body: 'hi' } },
      { public_id: 'pg1', comment_id: 'cm-1' },
    ],
    [
      'updateComment',
      { params: { id: 'cm-1', input: { body: 'new' } } },
      () => m.updateAnnotation,
      { user: ownerUser, publicId: 'pg1', id: 'cm-1', input: { body: 'new' } },
      { public_id: 'pg1', comment_id: 'cm-1' },
    ],
  ];

  it.each(OPS)(
    'replays %s with its frozen params and the key credential',
    async (operation, frozen, service, args, result, sideCalls) => {
      m.finalizeBundle.mockResolvedValue({ publicId: 'pg-new' });
      m.publishStoredArtifact.mockResolvedValue({ publicId: 'pg-new' });
      m.republishStoredArtifact.mockResolvedValue({ publicId: 'pg-new' });
      m.createShareLink.mockResolvedValue({ id: 'link-1', shareUrl: '/s/x' });
      m.createAnnotation.mockResolvedValue({ id: 'cm-1' });
      m.updateAnnotation.mockResolvedValue({ id: 'cm-1' });
      rows(row({ operation, frozen }));
      m.repo.claim.mockResolvedValue(row({ operation, frozen, status: 'executing' }));

      await approveMcpConfirmation(ID, OWNER, logger);

      const fn = service() as ReturnType<typeof vi.fn>;
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith({ ...args, credential: credentialFor(operation, frozen) });
      expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'approved', result });
      sideCalls?.();
    }
  );

  it('has a replay case for every operation', () => {
    // These are not publish actions; their replays are covered in their own describes.
    const own = ['deleteSession', 'startAgentExecution', 'deleteFunction', 'addDataLakeFile'];
    expect([...OPS.map(([op]) => op), ...own].sort()).toEqual([...MCP_CONFIRMATION_OPERATIONS].sort());
  });

  it.each([
    ['the access gate refuses the key', () => m.accessTier.mockResolvedValue('none'), 'credential_revoked'],
    [
      'the key now belongs to another user',
      () => m.validateById.mockResolvedValue({ ...freshKey, userId: 'someone-else' }),
      'credential_revoked',
    ],
    [
      'the outbound gate refuses the owner',
      () =>
        m.assertOutbound.mockRejectedValue(new HTTPError(403, 'Verify your account', { errorCode: 'trust_required' })),
      'trust_required',
    ],
  ])('fails the action when %s, runs nothing and refunds', async (_label, arrange, errorCode) => {
    arrange();
    rows(row());
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.updatePublishedPage).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, expect.objectContaining({ status: 'failed', errorCode }));
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });

  it('neither refunds nor reports failure when the run succeeded but recording it threw', async () => {
    rows(row(), row({ status: 'executing' }));
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.repo.settle.mockRejectedValueOnce(new Error('connection reset'));

    const doc = await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.updatePublishedPage).toHaveBeenCalledTimes(1);
    expect(m.repo.settle).toHaveBeenCalledTimes(1);
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'approved', result: { public_id: 'pg1' } });
    expect(m.refund).not.toHaveBeenCalled();
    expect(doc.status).toBe('executing');
  });

  it('still refunds when the run failed and recording the failure threw', async () => {
    rows(row(), row({ status: 'executing' }));
    m.repo.claim.mockResolvedValue(row({ status: 'executing' }));
    m.updatePublishedPage.mockRejectedValue(new Error('boom'));
    m.repo.settle.mockRejectedValueOnce(new Error('connection reset'));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });
});

describe('approveMcpConfirmation for a notebook delete', () => {
  const frozen = { params: { sessionId: 'sess-1' } };
  const deleteRow = (over: Row = {}) =>
    row({ operation: 'deleteSession', publicId: null, frozen, allowanceActionId: null, ...over });
  const notebookKey = { ...freshKey, scopes: ['notebooks:write'] };

  it('deletes the notebook as its owner, past no publish gate, and records it', async () => {
    m.validateById.mockResolvedValue(notebookKey);
    m.deleteOwnSession.mockResolvedValue({ newLastNotebookId: 'sess-2' });
    rows(deleteRow());
    m.repo.claim.mockResolvedValue(deleteRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.deleteOwnSession).toHaveBeenCalledTimes(1);
    expect(m.deleteOwnSession).toHaveBeenCalledWith(OWNER, 'sess-1', {
      logger,
      ability: { abilityFor: expect.objectContaining({ id: OWNER }) },
    });
    expect(m.assertOutbound).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, {
      status: 'approved',
      result: { session_id: 'sess-1', new_last_notebook_id: 'sess-2' },
    });
  });

  it('fails with credential_revoked when the key lost notebooks:write, deleting nothing', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['artifacts:publish', 'notebooks:read'] });
    rows(deleteRow());
    m.repo.claim.mockResolvedValue(deleteRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.deleteOwnSession).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
  });

  it('records the 404 of a notebook deleted since it was asked for', async () => {
    m.validateById.mockResolvedValue(notebookKey);
    m.deleteOwnSession.mockRejectedValue(new HTTPError(404, 'Session not found'));
    rows(deleteRow());
    m.repo.claim.mockResolvedValue(deleteRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', errorCode: null, error: 'Session not found' });
    expect(m.refund).not.toHaveBeenCalled();
  });
});

describe('approveMcpConfirmation for an agent run', () => {
  const params = {
    body: { session_id: 'sess-1', message: 'go', tools: ['web_fetch'] },
    model: 'm',
    approvedTools: ['web_fetch'],
  };
  const runRow = (over: Row = {}) =>
    row({ operation: 'startAgentExecution', publicId: null, frozen: { params }, allowanceActionId: null, ...over });
  const chatKey = {
    ...freshKey,
    scopes: ['ai:chat', 'agents:read'],
    billingOwnerType: 'user',
    organizationId: undefined,
    explicitScopeOnly: true,
  };

  it('checks current outbound trust and starts the frozen run as the key, ceiling included', async () => {
    m.validateById.mockResolvedValue(chatKey);
    m.replayAgentRun.mockResolvedValue({ execution_id: 'run-1', session_id: 'sess-1' });
    rows(runRow());
    m.repo.claim.mockResolvedValue(runRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.assertAiAccess).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }));
    expect(m.assertOutbound).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }));
    expect(m.replayAgentRun).toHaveBeenCalledWith(
      OWNER,
      params,
      {
        keyId: 'key-1',
        scopes: ['ai:chat', 'agents:read'],
        billingOwnerType: 'user',
        organizationId: undefined,
        explicitScopeOnly: true,
        exposureCeiling: 'private',
        ownerUntrusted: false,
      },
      logger
    );
    expect(m.repo.settle).toHaveBeenCalledWith(ID, {
      status: 'approved',
      result: { execution_id: 'run-1', session_id: 'sess-1' },
    });
  });

  it('records a current outbound trust refusal and starts no run', async () => {
    m.validateById.mockResolvedValue(chatKey);
    m.assertOutbound.mockRejectedValueOnce(
      new HTTPError(403, 'Verify your email', { errorCode: ACCOUNT_TRUST_REQUIRED_ERROR_CODE })
    );
    rows(runRow());
    m.repo.claim.mockResolvedValue(runRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.replayAgentRun).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, {
      status: 'failed',
      errorCode: ACCOUNT_TRUST_REQUIRED_ERROR_CODE,
      error: 'Verify your email',
    });
  });

  it("carries the untrusted owner's limits apiKeyAuth would put on the key", async () => {
    const limits = { requestsPerMinute: 1, requestsPerDay: 5 };
    m.untrustedLimits.mockResolvedValue({ rateLimit: {}, ownerUntrusted: true, unpaidAccountLimits: limits });
    m.validateById.mockResolvedValue({ ...chatKey, rateLimit: { requestsPerMinute: 60 }, oauthExchangeClientId: 'c1' });
    m.replayAgentRun.mockResolvedValue({ execution_id: 'run-1', session_id: 'sess-1' });
    rows(runRow());
    m.repo.claim.mockResolvedValue(runRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.untrustedLimits).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }), {
      rateLimit: { requestsPerMinute: 60 },
      billingOwnerType: 'user',
      oauthExchangeClientId: 'c1',
    });
    expect(m.replayAgentRun).toHaveBeenCalledWith(
      OWNER,
      params,
      expect.objectContaining({ explicitScopeOnly: true, ownerUntrusted: true, unpaidAccountLimits: limits }),
      logger
    );
  });

  it('fails with credential_revoked when the key was narrowed to non-spending scopes, starting nothing', async () => {
    m.accessTier.mockResolvedValue('nonSpending');
    m.validateById.mockResolvedValue(chatKey);
    rows(runRow());
    m.repo.claim.mockResolvedValue(runRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.replayAgentRun).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
  });

  it('fails with credential_revoked when the key lost ai:chat and ai:generate, starting nothing', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['agents:read', 'artifacts:publish'] });
    rows(runRow());
    m.repo.claim.mockResolvedValue(runRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.replayAgentRun).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
  });

  it('records the refusal of a run the owner can no longer start', async () => {
    m.validateById.mockResolvedValue(chatKey);
    m.replayAgentRun.mockRejectedValue(new HTTPError(409, 'Too many agent runs'));
    rows(runRow());
    m.repo.claim.mockResolvedValue(runRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'failed', errorCode: null, error: 'Too many agent runs' });
  });
});

describe('approveMcpConfirmation for a function delete', () => {
  const FN = '64b7f0c2a1b2c3d4e5f60718';
  const fnRow = (over: Row = {}) =>
    row({
      operation: 'deleteFunction',
      publicId: null,
      frozen: { params: { functionId: FN } },
      allowanceActionId: null,
      ...over,
    });

  it('deletes the function as its owner, past no outbound gate, and records it', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['functions:author'] });
    rows(fnRow());
    m.repo.claim.mockResolvedValue(fnRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.assertFunctionsEnabled).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }));
    expect(m.deleteCallableFunction).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }), FN);
    expect(m.assertOutbound).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'approved', result: { function_id: FN } });
  });

  it('fails with credential_revoked when the key lost functions:author, deleting nothing', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['functions:invoke'] });
    rows(fnRow());
    m.repo.claim.mockResolvedValue(fnRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.deleteCallableFunction).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
  });
});

describe('approveMcpConfirmation for a lake file add', () => {
  const params = { lakeId: 'lake-1', fileId: 'file-1', audience: 'frozen reader configuration' };
  const lakeRow = (over: Row = {}) =>
    row({ operation: 'addDataLakeFile', publicId: null, frozen: { params }, allowanceActionId: null, ...over });

  it('replays the add as the key and records the membership', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['datalake:write'] });
    const added = { lake_id: 'lake-1', file_id: 'file-1', file_count: 2, total_size_bytes: 9 };
    m.replayLakeFile.mockResolvedValue(added);
    rows(lakeRow());
    m.repo.claim.mockResolvedValue(lakeRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.replayLakeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: OWNER }),
      params,
      expect.objectContaining({ keyId: 'key-1' }),
      logger
    );
    expect(m.assertOutbound).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(ID, { status: 'approved', result: added });
  });

  it('records a stale approval without marking it approved', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['datalake:write'] });
    m.replayLakeFile.mockRejectedValue(
      new ConflictError('The lake audience changed', { errorCode: 'confirmation_stale' })
    );
    rows(lakeRow());
    m.repo.claim.mockResolvedValue(lakeRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'confirmation_stale' })
    );
  });

  it('fails with credential_revoked when the key lost datalake:write, adding nothing', async () => {
    m.validateById.mockResolvedValue({ ...freshKey, scopes: ['datalake:read'] });
    rows(lakeRow());
    m.repo.claim.mockResolvedValue(lakeRow({ status: 'executing' }));

    await approveMcpConfirmation(ID, OWNER, logger);

    expect(m.replayLakeFile).not.toHaveBeenCalled();
    expect(m.repo.settle).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ status: 'failed', errorCode: 'credential_revoked' })
    );
  });
});

describe('loadMcpConfirmation', () => {
  it.each([
    ['deleteFunction', ApiKeyScope.FUNCTIONS_AUTHOR, ApiKeyScope.ARTIFACTS_PUBLISH],
    ['addDataLakeFile', ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.FUNCTIONS_AUTHOR],
  ])('lets the requesting key poll %s only with its own scope', async (operation, scope, other) => {
    rows(row({ operation, status: 'approved', result: {} }));
    await expect(loadMcpConfirmation(ID, keyAccess('key-1', [scope]))).resolves.toMatchObject({ status: 'approved' });
    await expect(loadMcpConfirmation(ID, keyAccess('key-1', [other]))).rejects.toMatchObject({ statusCode: 403 });
  });

  it.each([ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE])(
    'lets the requesting key with %s poll an agent run',
    async scope => {
      rows(row({ operation: 'startAgentExecution', status: 'approved', result: { execution_id: 'run-1' } }));

      await expect(loadMcpConfirmation(ID, keyAccess('key-1', [scope]))).resolves.toMatchObject({
        status: 'approved',
        result: { execution_id: 'run-1' },
      });
    }
  );

  it.each([
    ['startAgentExecution', ApiKeyScope.ARTIFACTS_PUBLISH],
    ['updateSettings', ApiKeyScope.AI_CHAT],
  ])('rejects an unrelated scope for %s before settling a stale action', async (operation, scope) => {
    rows(row({ operation, expiresAt: new Date(0) }));

    await expect(loadMcpConfirmation(ID, keyAccess('key-1', [scope]))).rejects.toMatchObject({ statusCode: 403 });
    expect(m.repo.expireIfDue).not.toHaveBeenCalled();
  });

  it('settles an action stuck executing as failed with outcome_unknown, without a refund', async () => {
    rows(row({ status: 'executing' }));
    m.repo.failIfStuck.mockResolvedValue(row({ status: 'failed', errorCode: 'outcome_unknown' }));

    const doc = await loadMcpConfirmation(ID, keyAccess());

    expect(m.repo.failIfStuck).toHaveBeenCalledWith(ID);
    expect(doc).toMatchObject({ status: 'failed', errorCode: 'outcome_unknown' });
    expect(m.refund).not.toHaveBeenCalled();
  });

  it('leaves an action that is still within its execution bound executing', async () => {
    rows(row({ status: 'executing' }));

    expect((await loadMcpConfirmation(ID, { userId: OWNER })).status).toBe('executing');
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
  it('withdraws an agent-run confirmation for the requesting AI key', async () => {
    rows(row({ operation: 'startAgentExecution', allowanceActionId: null }));
    m.repo.withdraw.mockResolvedValue(
      row({ operation: 'startAgentExecution', status: 'withdrawn', allowanceActionId: null })
    );

    const doc = await withdrawMcpConfirmation(ID, keyAccess('key-1', [ApiKeyScope.AI_CHAT]));

    expect(m.repo.withdraw).toHaveBeenCalledWith(ID, { credentialKeyId: 'key-1' });
    expect(doc.status).toBe('withdrawn');
  });

  it('refuses withdrawal when the requesting key lacks the operation scope', async () => {
    rows(row({ operation: 'startAgentExecution' }));

    await expect(withdrawMcpConfirmation(ID, keyAccess())).rejects.toMatchObject({ statusCode: 403 });
    expect(m.repo.withdraw).not.toHaveBeenCalled();
  });

  it('withdraws for the key that asked for it', async () => {
    rows(row());
    m.repo.withdraw.mockResolvedValue(row({ status: 'withdrawn' }));

    const doc = await withdrawMcpConfirmation(ID, keyAccess());

    expect(m.repo.withdraw).toHaveBeenCalledWith(ID, { credentialKeyId: 'key-1' });
    expect(doc.status).toBe('withdrawn');
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });

  it('keeps the allowance counted when a sibling action on the same draft was approved', async () => {
    rows(row({ _id: 'c2', operation: 'finalize' }));
    m.repo.withdraw.mockResolvedValue(row({ _id: 'c2', operation: 'finalize', status: 'withdrawn' }));
    m.repo.allowanceInUse.mockResolvedValue(true);

    await withdrawMcpConfirmation('c2', keyAccess());

    expect(m.repo.allowanceInUse).toHaveBeenCalledWith(OWNER, 'action-1', 'c2');
    expect(m.refund).not.toHaveBeenCalled();
  });

  it('hands a shared allowance entry back only once no sibling holding it can still run', async () => {
    const status: Record<string, string> = { c1: 'pending', c2: 'pending' };
    const sibling = (id: string) =>
      row({ _id: id, operation: 'finalize', frozen: { params: { draftId: 'draft-1' } }, status: status[id] });
    m.repo.findById.mockImplementation(async (id: string) => sibling(id));
    m.repo.allowanceInUse.mockImplementation(async (_user: string, _entry: string, exceptId: string) =>
      Object.entries(status).some(([id, s]) => id !== exceptId && ['pending', 'executing', 'approved'].includes(s))
    );
    m.repo.withdraw.mockImplementation(async (id: string) => ((status[id] = 'withdrawn'), sibling(id)));
    m.repo.decline.mockImplementation(async (id: string) => ((status[id] = 'declined'), sibling(id)));

    await withdrawMcpConfirmation('c2', keyAccess());
    expect(m.repo.allowanceInUse).toHaveBeenCalledWith(OWNER, 'action-1', 'c2');
    expect(m.refund).not.toHaveBeenCalled();

    await denyMcpConfirmation('c1', OWNER);
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });

  it('withdraws for the owner', async () => {
    rows(row());
    m.repo.withdraw.mockResolvedValue(row({ status: 'withdrawn' }));

    await withdrawMcpConfirmation(ID, { userId: OWNER });

    expect(m.repo.withdraw).toHaveBeenCalledWith(ID, { userId: OWNER });
  });

  it('hides the action from another key as a 404', async () => {
    rows(row());

    await expect(withdrawMcpConfirmation(ID, keyAccess('key-2'))).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(m.repo.withdraw).not.toHaveBeenCalled();
  });
});

describe('finalize hold refunds', () => {
  const DRAFT = '0b7e4f6a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
  const FINALIZE = { params: { draftId: DRAFT }, before: null };
  const hold = (over: Row = {}) => row({ operation: 'finalize', publicId: null, frozen: FINALIZE, ...over });
  const notFound = Object.assign(new Error('NotFound'), { name: 'NotFound' });

  const PATHS: Array<[string, () => Promise<unknown>]> = [
    [
      'withdraw',
      async () => {
        rows(hold());
        m.repo.withdraw.mockResolvedValue(hold({ status: 'withdrawn' }));
        await withdrawMcpConfirmation(ID, keyAccess());
      },
    ],
    [
      'decline',
      async () => {
        rows(hold());
        m.repo.decline.mockResolvedValue(hold({ status: 'declined' }));
        await denyMcpConfirmation(ID, OWNER);
      },
    ],
    [
      'lazy expiry',
      async () => {
        rows(hold({ expiresAt: new Date(Date.now() - 1) }), hold({ status: 'expired' }));
        m.repo.expireIfDue.mockResolvedValue(hold({ status: 'expired' }));
        await loadMcpConfirmation(ID, keyAccess());
      },
    ],
    [
      'a failed replay',
      async () => {
        rows(hold());
        m.repo.claim.mockResolvedValue(hold({ status: 'executing' }));
        m.finalizeBundle.mockRejectedValue(
          new HTTPError(404, 'Draft not found or expired', { errorCode: 'draft_not_found' })
        );
        await approveMcpConfirmation(ID, OWNER, logger);
        expect(m.repo.settle).toHaveBeenCalledWith(ID, expect.objectContaining({ status: 'failed' }));
      },
    ],
  ];

  it.each(PATHS)('retires the draft, then refunds, on %s while the draft is still unpublished', async (_path, run) => {
    await run();

    expect(m.headObject).toHaveBeenCalledWith(`drafts/${DRAFT}/_manifest.json`);
    expect(m.deleteObject).toHaveBeenCalledTimes(1);
    expect(m.deleteObject).toHaveBeenCalledWith(`drafts/${DRAFT}/_manifest.json`);
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
    expect(m.deleteObject.mock.invocationCallOrder[0]).toBeLessThan(m.refund.mock.invocationCallOrder[0]);
  });

  it.each(PATHS)('keeps the entry counted on %s when the draft cannot be retired', async (_path, run) => {
    m.deleteObject.mockRejectedValue(new Error('AccessDenied'));

    await run();

    expect(m.deleteObject).toHaveBeenCalledWith(`drafts/${DRAFT}/_manifest.json`);
    expect(m.refund).not.toHaveBeenCalled();
  });

  it.each(PATHS)('keeps the entry counted on %s once the draft was published elsewhere', async (_path, run) => {
    m.headObject.mockRejectedValue(notFound);

    await run();

    expect(m.headObject).toHaveBeenCalledWith(`drafts/${DRAFT}/_manifest.json`);
    expect(m.deleteObject).not.toHaveBeenCalled();
    expect(m.refund).not.toHaveBeenCalled();
  });

  it('keeps the entry counted when the draft check itself fails', async () => {
    m.headObject.mockRejectedValue(new Error('socket hang up'));
    rows(hold());
    m.repo.decline.mockResolvedValue(hold({ status: 'declined' }));

    await denyMcpConfirmation(ID, OWNER);

    expect(m.refund).not.toHaveBeenCalled();
  });

  it('does not look up a draft for a hold that is not a finalize', async () => {
    rows(row());
    m.repo.decline.mockResolvedValue(row({ status: 'declined' }));

    await denyMcpConfirmation(ID, OWNER);

    expect(m.headObject).not.toHaveBeenCalled();
    expect(m.deleteObject).not.toHaveBeenCalled();
    expect(m.refund).toHaveBeenCalledTimes(1);
    expect(m.refund).toHaveBeenCalledWith(OWNER, 'action-1');
  });
});

describe('approveMcpConfirmation feature use', () => {
  const approve = async (operation: string, params: Row) => {
    const action = row({ operation, frozen: { params } });
    rows(action, row({ status: 'approved' }));
    m.repo.claim.mockResolvedValue({ ...action, status: 'executing' });
    await approveMcpConfirmation(ID, OWNER, logger);
  };
  const stored = { artifactId: 'art-1', slug: 'notes', visibility: 'public', accessGate: null };

  it.each([
    ['finalize', { draftId: 'draft-1' }, m.finalizeBundle],
    ['publishStored', stored, m.publishStoredArtifact],
  ])('records an approved %s once it succeeds, with no client', async (operation, params, service) => {
    service.mockResolvedValue({ publicId: 'pg-new', firstPublish: true });
    await approve(operation, params);
    expect(recordFeatureUsed).toHaveBeenCalledExactlyOnceWith({ feature: 'artifact_published', userId: OWNER }, logger);
  });

  it.each([
    ['finalize', { draftId: 'draft-1' }, m.finalizeBundle],
    ['publishStored', stored, m.publishStoredArtifact],
  ])('records nothing when an approved %s fails', async (operation, params, service) => {
    service.mockRejectedValue(new ConflictError('taken'));
    await approve(operation, params);
    expect(recordFeatureUsed).not.toHaveBeenCalled();
  });

  it('does not record a finalize that overwrote a page', async () => {
    m.finalizeBundle.mockResolvedValue({ publicId: 'pg1', firstPublish: false });
    await approve('finalize', { draftId: 'draft-1' });
    expect(m.finalizeBundle).toHaveBeenCalled();
    expect(recordFeatureUsed).not.toHaveBeenCalled();
  });

  it('does not record a republish', async () => {
    m.republishStoredArtifact.mockResolvedValue({ publicId: 'pg1' });
    await approve('republishStored', { artifactId: 'art-1', publicId: 'pg1' });
    expect(m.republishStoredArtifact).toHaveBeenCalled();
    expect(recordFeatureUsed).not.toHaveBeenCalled();
  });
});
