/**
 * Admin single named platform GitHub connection. Other rows, including the system default and
 * organization connections, answer 404.
 *
 * @route GET /api/admin/github/platform-connections/[id]
 * @route PUT /api/admin/github/platform-connections/[id]
 * @route DELETE /api/admin/github/platform-connections/[id]
 */

import { adminApi } from '@server/middlewares/adminApi';
import {
  UpdatePlatformConnectionSchema,
  buildPlatformConnectionResponse,
  diffPlatformConnectionUpdate,
  platformConnectionDisplayName,
} from '@server/admin/githubPlatformConnections';
import { orgGitHubConnectionRepository, withTransaction } from '@bike4mind/database';
import { isEncrypted } from '@bike4mind/server-utils/security/secretEncryption';
import { decryptStoredSecret } from '@bike4mind/server-utils/security/tokenEncryption';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { Logger } from '@bike4mind/observability';
import { ApiKeyScope } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const logger = new Logger({ metadata: { component: 'admin-github-platform-connection' } });

function readId(query: Record<string, unknown>): string {
  const id = query.id;
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('id is required');
  return id;
}

async function loadMaskedKey(id: string): Promise<string | undefined> {
  try {
    const withCreds = await orgGitHubConnectionRepository.findPlatformConnectionByIdWithCredentials(id);
    if (withCreds?.privateKey && isEncrypted(withCreds.privateKey)) {
      return decryptStoredSecret(withCreds.privateKey);
    }
  } catch (error) {
    logger.error('[Admin] Failed to decrypt credentials for masking', {
      connectionId: id,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
  return undefined;
}

const handler = adminApi({
  adminPermissions: { GET: 'support:read', PUT: 'settings:manage', DELETE: 'settings:manage' },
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
    const id = readId(req.query);
    const connection = await orgGitHubConnectionRepository.findPlatformConnectionById(id);
    if (!connection) throw new NotFoundError('Platform GitHub connection not found');

    const decryptedPrivateKey = await loadMaskedKey(id);
    return res.json({ connection: buildPlatformConnectionResponse(connection, { decryptedPrivateKey }) });
  })
  .put(async (req, res) => {
    const id = readId(req.query);
    const parseResult = UpdatePlatformConnectionSchema.safeParse(req.body);
    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues[0]?.message || 'Invalid request body');
    }
    const data = parseResult.data;

    const connection = await orgGitHubConnectionRepository.findPlatformConnectionById(id);
    if (!connection) throw new NotFoundError('Platform GitHub connection not found');

    const updated = await withTransaction(async () => {
      const result = await orgGitHubConnectionRepository.update({
        id: connection.id,
        name: data.name,
        allowedRepositories: data.allowedRepositories,
        enabled: data.enabled,
      });
      if (!result) throw new NotFoundError('Failed to update connection');

      await recordAdminActionFromRequest(req, {
        action: 'integration.github_connection.updated',
        target: { kind: 'settings', id: connection.id, displayName: platformConnectionDisplayName(result.name) },
        summary: 'updated named platform github connection',
        details: { platformConnection: true, name: result.name },
        changes: diffPlatformConnectionUpdate(connection, data),
      });
      return result;
    });

    logger.info('[Admin] Updated named platform GitHub connection', {
      connectionId: connection.id,
      updates: Object.keys(data),
      adminUserId: req.user!.id,
    });

    const decryptedPrivateKey = await loadMaskedKey(id);
    return res.json({ connection: buildPlatformConnectionResponse(updated, { decryptedPrivateKey }) });
  })
  .delete(async (req, res) => {
    const id = readId(req.query);
    const connection = await orgGitHubConnectionRepository.findPlatformConnectionById(id);
    if (!connection) throw new NotFoundError('Platform GitHub connection not found');

    await withTransaction(async () => {
      await orgGitHubConnectionRepository.delete(connection.id);
      await recordAdminActionFromRequest(req, {
        action: 'integration.github_connection.deleted',
        target: { kind: 'settings', id: connection.id, displayName: platformConnectionDisplayName(connection.name) },
        summary: 'deleted named platform github connection',
        details: { platformConnection: true, name: connection.name, connectionType: connection.connectionType },
      });
    });

    logger.info('[Admin] Deleted named platform GitHub connection', {
      connectionId: connection.id,
      adminUserId: req.user!.id,
    });

    return res.json({ success: true, message: 'GitHub connection deleted successfully' });
  });

export default handler;
