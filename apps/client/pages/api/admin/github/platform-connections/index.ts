/**
 * Admin named platform GitHub App connections.
 *
 * A named platform connection is a GitHub App installation with no organization that is not the
 * system default. Several can coexist, each identified by name.
 *
 * @route GET /api/admin/github/platform-connections - List named connections
 * @route POST /api/admin/github/platform-connections - Create a named connection
 */

import { adminApi } from '@server/middlewares/adminApi';
import {
  CreatePlatformConnectionSchema,
  buildPlatformConnectionResponse,
  platformConnectionDisplayName,
} from '@server/admin/githubPlatformConnections';
import { orgGitHubConnectionRepository, withTransaction } from '@bike4mind/database';
import { encryptSecret } from '@bike4mind/server-utils/security/secretEncryption';
import { decryptStoredSecret } from '@bike4mind/server-utils/security/tokenEncryption';
import { Config } from '@bike4mind/server-utils/utils/config';
import { BadRequestError, ConflictError, InternalServerError } from '@bike4mind/server-utils/utils/errors';
import { validatePrivateKeyFormat } from '@bike4mind/server-utils/utils/validators';
import { Logger } from '@bike4mind/observability';
import { ApiKeyScope } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const logger = new Logger({ metadata: { component: 'admin-github-platform-connections' } });

const normalizePem = (pem: string) => pem.replace(/\r\n/g, '\n').trim();

function sameStoredKey(stored: string | undefined, supplied: string): boolean {
  if (!stored) return false;
  try {
    return normalizePem(decryptStoredSecret(stored)) === normalizePem(supplied);
  } catch {
    return false;
  }
}

const handler = adminApi({
  adminPermissions: { POST: 'settings:manage', GET: 'support:read' },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .use(
    rateLimit({
      limit: 60,
      windowMs: 60 * 60 * 1000,
    })
  )
  .get(async (req, res) => {
    const connections = await orgGitHubConnectionRepository.listPlatformConnections();
    return res.json({ connections: connections.map(connection => buildPlatformConnectionResponse(connection)) });
  })
  .post(async (req, res) => {
    const parseResult = CreatePlatformConnectionSchema.safeParse(req.body);
    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues[0]?.message || 'Invalid request body');
    }
    const data = parseResult.data;

    if (!validatePrivateKeyFormat(data.privateKey)) {
      throw new BadRequestError('Invalid private key format. Expected PEM format.');
    }

    const encryptionKey = Config.SECRET_ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new InternalServerError('Server configuration error');
    }

    const sameApp = await orgGitHubConnectionRepository.findPlatformConnectionsByAppId(data.appId);
    if (sameApp.some(row => !sameStoredKey(row.privateKey, data.privateKey))) {
      throw new ConflictError(
        'A connection for this appId already exists with a different private key. Rotate the key first.'
      );
    }

    const existing = await orgGitHubConnectionRepository.listPlatformConnections();
    if (existing.some(row => row.installationId === data.installationId)) {
      throw new ConflictError('A named connection for this installationId already exists.');
    }

    const connectionData: Parameters<typeof orgGitHubConnectionRepository.create>[0] = {
      organizationId: null,
      name: data.name,
      connectionType: 'github_app',
      appId: data.appId,
      installationId: data.installationId,
      privateKey: encryptSecret(data.privateKey, encryptionKey),
      allowedRepositories: data.allowedRepositories || [],
      connectedBy: req.user!.id,
      connectedAt: new Date(),
      enabled: true,
      isSystemDefault: false,
    };

    const connection = await withTransaction(async () => {
      const created = await orgGitHubConnectionRepository.create(connectionData);
      await recordAdminActionFromRequest(req, {
        action: 'integration.github_connection.created',
        target: { kind: 'settings', id: created.id, displayName: platformConnectionDisplayName(data.name) },
        summary: 'created named platform github connection',
        details: {
          platformConnection: true,
          name: data.name,
          connectionType: 'github_app',
          appId: data.appId,
          installationId: data.installationId,
          allowedRepositories: connectionData.allowedRepositories,
        },
      });
      return created;
    });

    logger.info('[Admin] Created named platform GitHub connection', {
      connectionId: connection.id,
      adminUserId: req.user!.id,
    });

    return res.status(201).json(buildPlatformConnectionResponse(connection, { decryptedPrivateKey: data.privateKey }));
  });

export default handler;
