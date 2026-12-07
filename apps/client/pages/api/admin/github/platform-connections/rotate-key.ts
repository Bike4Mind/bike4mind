/**
 * Admin rotate the private key shared by named platform GitHub connections.
 * Updates every named row with the given appId. The system default has its own rotate-key route.
 *
 * @route POST /api/admin/github/platform-connections/rotate-key
 */

import { adminApi } from '@server/middlewares/adminApi';
import { RotatePlatformKeySchema, platformConnectionDisplayName } from '@server/admin/githubPlatformConnections';
import { orgGitHubConnectionRepository, withTransaction } from '@bike4mind/database';
import { encryptSecret } from '@bike4mind/server-utils/security/secretEncryption';
import { Config } from '@bike4mind/server-utils/utils/config';
import { BadRequestError, InternalServerError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { validatePrivateKeyFormat } from '@bike4mind/server-utils/utils/validators';
import { Logger } from '@bike4mind/observability';
import { ApiKeyScope } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const logger = new Logger({ metadata: { component: 'admin-github-platform-rotate-key' } });

const handler = adminApi({
  adminPermissions: { POST: 'settings:manage' },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .use(
    rateLimit({
      limit: 3,
      windowMs: 60 * 60 * 1000,
    })
  )
  .post(async (req, res) => {
    const parseResult = RotatePlatformKeySchema.safeParse(req.body);
    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues[0]?.message || 'Invalid request body');
    }
    const { appId, privateKey } = parseResult.data;

    const rows = await orgGitHubConnectionRepository.findPlatformConnectionsByAppId(appId);
    if (rows.length === 0) {
      throw new NotFoundError('No platform GitHub connection found for this appId');
    }

    if (!validatePrivateKeyFormat(privateKey)) {
      throw new BadRequestError('Invalid private key format. Expected PEM format.');
    }

    const encryptionKey = Config.SECRET_ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new InternalServerError('Server configuration error');
    }
    const encryptedPrivateKey = encryptSecret(privateKey, encryptionKey);

    await withTransaction(async () => {
      for (const row of rows) {
        const updated = await orgGitHubConnectionRepository.update(
          { id: row.id, privateKey: encryptedPrivateKey },
          { unset: ['cachedAccessToken', 'tokenExpiresAt', 'tokenCachedAt'] }
        );
        if (!updated) {
          throw new NotFoundError('Failed to update connection');
        }
        await recordAdminActionFromRequest(req, {
          action: 'integration.github_connection.key_rotated',
          target: { kind: 'settings', id: row.id, displayName: platformConnectionDisplayName(row.name) },
          summary: 'rotated named platform github app private key',
          details: { platformConnection: true, name: row.name, appId },
        });
      }
    });

    logger.info('[Admin] Rotated platform GitHub App private key', {
      connectionCount: rows.length,
      adminUserId: req.user!.id,
    });

    return res.json({
      success: true,
      updated: rows.length,
      message: 'Private key rotated successfully. Cached tokens have been cleared.',
    });
  });

export default handler;
