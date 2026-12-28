import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  deleteEmbedMock,
  deleteRequestsMock,
  purgePublishedMock,
  hideAnnotationsMock,
  revokeDriveMock,
  revokeAtlassianMock,
  flagConnectionsMock,
  withdrawListingsMock,
  deleteAuthEventsMock,
  retainTracesMock,
  removeFromDetectionsMock,
  removeFromWatchesMock,
  removeFromEvalSetsMock,
  deleteLimitEventsMock,
  deleteRoleAssignmentsMock,
  deleteSignInsMock,
  findUserMock,
} = vi.hoisted(() => ({
  deleteEmbedMock: vi.fn(),
  deleteRequestsMock: vi.fn(),
  purgePublishedMock: vi.fn(),
  hideAnnotationsMock: vi.fn(),
  revokeDriveMock: vi.fn(),
  revokeAtlassianMock: vi.fn(),
  flagConnectionsMock: vi.fn(),
  withdrawListingsMock: vi.fn(),
  deleteAuthEventsMock: vi.fn(),
  retainTracesMock: vi.fn(),
  removeFromDetectionsMock: vi.fn(),
  removeFromWatchesMock: vi.fn(),
  removeFromEvalSetsMock: vi.fn(),
  deleteLimitEventsMock: vi.fn(),
  deleteRoleAssignmentsMock: vi.fn(),
  deleteSignInsMock: vi.fn(),
  findUserMock: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  User: { findById: findUserMock },
  authEventRepository: { deleteAllForUser: deleteAuthEventsMock },
  embedConversationRepository: { deleteAllForUser: deleteEmbedMock },
  integrationRequestRepository: { deleteAllForUser: deleteRequestsMock },
  hideDeletedAuthorAnnotations: hideAnnotationsMock,
  shadowDetectionRepository: { removeUser: removeFromDetectionsMock },
  campaignWatchRepository: { removeUser: removeFromWatchesMock },
  detectionKeepActiveRepository: { removeUser: vi.fn() },
  abuseEvalSetRepository: { removeUser: removeFromEvalSetsMock },
  userLimitEventRepository: { deleteAllForUser: deleteLimitEventsMock },
  oauthClientSignInRepository: { deleteAllForUser: deleteSignInsMock },
  oauthClientRoleAssignmentRepository: { deleteAllForUser: deleteRoleAssignmentsMock },
}));
vi.mock('../auth/signupNetworkLimits', () => ({ retainDeletedSignupTraces: retainTracesMock }));
vi.mock('./publish/purgeUserPublishedArtifacts', () => ({
  purgeUserPublishedArtifacts: purgePublishedMock,
}));
vi.mock('../skillMarket/market', () => ({ withdrawAuthorListings: withdrawListingsMock }));
vi.mock('../integrations/google/drive/common', () => ({
  revokeDriveGrant: revokeDriveMock,
  decryptStoredToken: (v: string | undefined) => (v ? `plain-${v}` : null),
}));
vi.mock('../integrations/google/drive/flagConnectionsStoppedByDisconnect', () => ({
  flagConnectionsStoppedByDisconnect: flagConnectionsMock,
}));
vi.mock('../integrations/jira/revokeAtlassianGrant', () => ({
  revokeAtlassianGrant: revokeAtlassianMock,
}));

import { purgeDeletedUserData, readUserIntegrationGrants } from './purgeDeletedUserData';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeEach(() => {
  deleteEmbedMock.mockReset().mockResolvedValue(undefined);
  deleteRequestsMock.mockReset().mockResolvedValue(0);
  purgePublishedMock.mockReset().mockResolvedValue(undefined);
  hideAnnotationsMock.mockReset().mockResolvedValue(0);
  withdrawListingsMock.mockReset().mockResolvedValue(0);
  deleteAuthEventsMock.mockReset().mockResolvedValue(0);
  deleteSignInsMock.mockReset().mockResolvedValue(0);
  deleteRoleAssignmentsMock.mockReset().mockResolvedValue(0);
  removeFromDetectionsMock.mockReset().mockResolvedValue(0);
  removeFromWatchesMock.mockReset().mockResolvedValue(undefined);
  removeFromEvalSetsMock.mockReset().mockResolvedValue(0);
  retainTracesMock.mockReset().mockResolvedValue(0);
  revokeDriveMock.mockReset().mockResolvedValue('revoked');
  revokeAtlassianMock.mockReset().mockResolvedValue('revoked');
  flagConnectionsMock.mockReset().mockResolvedValue({ affectedOrgConnections: 0, affectedPersonalConnections: 0 });
  logger.error.mockReset();
});

describe('purgeDeletedUserData', () => {
  it('purges embed history, integration requests and published artifacts for the user', async () => {
    await purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null });

    expect(deleteEmbedMock).toHaveBeenCalledWith('u1');
    expect(deleteRequestsMock).toHaveBeenCalledWith('u1');
    expect(purgePublishedMock).toHaveBeenCalledWith('u1', { deletedBy: 'admin1', logger });
    expect(hideAnnotationsMock).toHaveBeenCalledWith('u1');
    expect(withdrawListingsMock).toHaveBeenCalledWith('u1');
    expect(deleteAuthEventsMock).toHaveBeenCalledWith('u1');
    expect(removeFromDetectionsMock).toHaveBeenCalledWith('u1');
    expect(removeFromWatchesMock).toHaveBeenCalledWith('u1');
    expect(removeFromEvalSetsMock).toHaveBeenCalledWith('u1');
    expect(deleteLimitEventsMock).toHaveBeenCalledWith('u1');
    expect(deleteSignInsMock).toHaveBeenCalledWith('u1');
    expect(deleteRoleAssignmentsMock).toHaveBeenCalledWith('u1');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs instead of throwing when deleting app sign-in records fails, and still runs the later steps', async () => {
    deleteSignInsMock.mockRejectedValue(new Error('sign-ins down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('app sign-in records'));
    expect(deleteLimitEventsMock).toHaveBeenCalledWith('u1');
  });

  it('logs instead of throwing when deleting limit events or leaving campaign watches fails', async () => {
    deleteLimitEventsMock.mockRejectedValue(new Error('limit events down'));
    removeFromWatchesMock.mockRejectedValue(new Error('watches down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('limit events'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('campaign watches'));
    expect(removeFromEvalSetsMock).toHaveBeenCalledWith('u1');
  });

  it('reads only the integration credentials from the stored user row', async () => {
    const grants = { googleDrive: null, atlassianConnect: null };
    const lean = vi.fn().mockResolvedValue(grants);
    findUserMock.mockReturnValue({ lean });

    await expect(readUserIntegrationGrants('u1')).resolves.toBe(grants);
    expect(findUserMock).toHaveBeenCalledWith('u1', 'googleDrive atlassianConnect');
  });

  it('logs instead of throwing when deleting OAuth client role assignments fails', async () => {
    deleteRoleAssignmentsMock.mockRejectedValue(new Error('roles down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('OAuth client role assignments'));
    expect(deleteLimitEventsMock).toHaveBeenCalledWith('u1');
  });

  it('logs instead of throwing when removing the user from shadow detections fails', async () => {
    removeFromDetectionsMock.mockRejectedValue(new Error('detections down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('shadow detections'));
  });

  it('logs instead of throwing when removing the user from evaluation sets fails', async () => {
    removeFromEvalSetsMock.mockRejectedValue(new Error('eval sets down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('evaluation sets'));
  });

  it('logs instead of throwing when deleting auth events fails', async () => {
    deleteAuthEventsMock.mockRejectedValue(new Error('auth events down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('delete auth events'));
  });

  it('keeps the hashed signup traces before deleting the auth events', async () => {
    retainTracesMock.mockImplementation(async () => {
      expect(deleteAuthEventsMock).not.toHaveBeenCalled();
      return 1;
    });

    await purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null });

    expect(retainTracesMock).toHaveBeenCalledWith('u1');
    expect(deleteAuthEventsMock).toHaveBeenCalledWith('u1');
  });

  it('still deletes the auth events when keeping the traces fails', async () => {
    retainTracesMock.mockRejectedValue(new Error('traces down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(deleteAuthEventsMock).toHaveBeenCalledWith('u1');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('signup traces'));
  });

  it('still hides annotations when withdrawing Skill Market listings fails, and never throws', async () => {
    withdrawListingsMock.mockRejectedValue(new Error('market down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Skill Market listings'));
    expect(hideAnnotationsMock).toHaveBeenCalledWith('u1');
  });

  it('still purges published artifacts when the embed purge fails, and never throws', async () => {
    deleteEmbedMock.mockRejectedValue(new Error('embed down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(purgePublishedMock).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('embed conversations'));
  });

  it('still purges the rest when the integration-request purge fails, and never throws', async () => {
    deleteRequestsMock.mockRejectedValue(new Error('requests down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('integration requests'));
    expect(purgePublishedMock).toHaveBeenCalled();
    expect(hideAnnotationsMock).toHaveBeenCalledWith('u1');
  });

  it('logs instead of throwing when the published-artifact purge fails', async () => {
    purgePublishedMock.mockRejectedValue(new Error('publish down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('published artifacts'));
    expect(hideAnnotationsMock).toHaveBeenCalledWith('u1');
  });

  it('logs instead of throwing when hiding annotations fails', async () => {
    hideAnnotationsMock.mockRejectedValue(new Error('annotations down'));

    await expect(
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants: null })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('hide annotations'));
  });

  describe('integration grants', () => {
    const expiresAt = new Date();
    const purge = (integrationGrants: Parameters<typeof purgeDeletedUserData>[1]['integrationGrants']) =>
      purgeDeletedUserData('u1', { deletedBy: 'admin1', logger, integrationGrants });

    it('revokes the Drive grant by its refresh token and the Atlassian token', async () => {
      await purge({
        googleDrive: { accessToken: 'enc-drive-access', refreshToken: 'enc-drive-refresh', expiresAt },
        atlassianConnect: {
          accessToken: 'enc-atl-access',
          refreshToken: 'enc-atl-refresh',
          expiresAt,
          siteName: 'site',
          resources: [],
          connectedAt: expiresAt,
        },
      });

      expect(revokeDriveMock).toHaveBeenCalledWith('enc-drive-refresh', 'deleted user u1');
      expect(flagConnectionsMock).toHaveBeenCalledWith('u1', 'plain-enc-drive-refresh');
      expect(revokeAtlassianMock).toHaveBeenNthCalledWith(1, 'enc-atl-refresh', 'deleted user u1');
      expect(revokeAtlassianMock).toHaveBeenNthCalledWith(2, 'enc-atl-access', 'deleted user u1');
    });

    it('falls back to the Drive access token when no refresh token was stored', async () => {
      await purge({ googleDrive: { accessToken: 'enc-drive-access', expiresAt }, atlassianConnect: null });

      expect(revokeDriveMock).toHaveBeenCalledWith('enc-drive-access', 'deleted user u1');
      // No refresh token means no grant an org connection could share; personal ones still stop.
      expect(flagConnectionsMock).toHaveBeenCalledWith('u1', null);
    });

    it('skips the Drive revoke when the user never connected Drive', async () => {
      await purge({ googleDrive: null, atlassianConnect: null });

      expect(revokeDriveMock).not.toHaveBeenCalled();
      expect(flagConnectionsMock).not.toHaveBeenCalled();
    });

    it('revokes only after the local purge steps, so a stalled provider cannot skip them', async () => {
      revokeDriveMock.mockImplementation(async () => {
        expect(deleteEmbedMock).toHaveBeenCalled();
        expect(deleteRequestsMock).toHaveBeenCalled();
        expect(purgePublishedMock).toHaveBeenCalled();
        expect(hideAnnotationsMock).toHaveBeenCalled();
        expect(deleteAuthEventsMock).toHaveBeenCalled();
        return 'revoked';
      });

      await purge({ googleDrive: { accessToken: 'a', refreshToken: 'r', expiresAt }, atlassianConnect: null });

      expect(revokeDriveMock).toHaveBeenCalled();
    });

    it('logs instead of throwing when the Drive flagging fails', async () => {
      flagConnectionsMock.mockRejectedValue(new Error('mongo down'));

      await expect(
        purge({ googleDrive: { accessToken: 'a', refreshToken: 'r', expiresAt }, atlassianConnect: null })
      ).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Drive connections stopped by the revoke'));
    });

    it('still revokes Drive when the Atlassian step throws', async () => {
      revokeAtlassianMock.mockRejectedValue(new Error('boom'));

      await expect(
        purge({
          googleDrive: { accessToken: 'a', refreshToken: 'r', expiresAt },
          atlassianConnect: {
            accessToken: 'aa',
            refreshToken: 'ar',
            expiresAt,
            siteName: 'site',
            resources: [],
            connectedAt: expiresAt,
          },
        })
      ).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Atlassian grant'));
      expect(revokeDriveMock).toHaveBeenCalledWith('r', 'deleted user u1');
      expect(flagConnectionsMock).toHaveBeenCalledWith('u1', 'plain-r');
    });

    it('still purges the rest when a revoke fails', async () => {
      revokeDriveMock.mockResolvedValue('failed');
      revokeAtlassianMock.mockResolvedValue('failed');

      await purge({ googleDrive: { accessToken: 'a', refreshToken: 'r', expiresAt }, atlassianConnect: null });

      expect(deleteEmbedMock).toHaveBeenCalledWith('u1');
      expect(deleteRequestsMock).toHaveBeenCalledWith('u1');
      expect(purgePublishedMock).toHaveBeenCalled();
      expect(hideAnnotationsMock).toHaveBeenCalledWith('u1');
    });
  });
});
