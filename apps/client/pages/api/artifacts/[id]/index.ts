import { ARTIFACT_DB } from '@bike4mind/server-utils/artifacts/artifactAccess';
import { artifactService } from '@bike4mind/services';
import { artifactRepository, artifactContentRepository, artifactVersionRepository } from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { artifactShareAudience, enforceExposureCeiling, requestExposureCeiling } from '@server/sharing/exposureCeiling';
import { ApiKeyScope } from '@bike4mind/common';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { hideArtifactDenial } from '@bike4mind/server-utils/artifacts/artifactAccess';
import { publicationCredential } from '@server/publish/publicationCredential';
import { z } from 'zod';

const UpdateArtifactSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  description: z.string().max(1000).optional(),
  content: z.string().min(1).optional(),
  visibility: z.enum(['private', 'project', 'organization', 'public']).optional(),
  tags: z.array(z.string().max(50)).max(20).optional(),
  versionTag: z.string().max(100).optional(),
  status: z.enum(['draft', 'review', 'published', 'archived']).optional(),
  permissions: z
    .object({
      canRead: z.array(z.string()).optional(),
      canWrite: z.array(z.string()).optional(),
      canDelete: z.array(z.string()).optional(),
      isPublic: z.boolean().optional(),
      inheritFromProject: z.boolean().optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createNewVersion: z.boolean().optional(),
  versionMessage: z.string().max(500).optional(),
});

const NOTEBOOKS_WRITE_REQUIRED = 'This API key is read-only for notebooks; notebooks:write is required';
const PUBLISH_REQUIRED = 'Taking down live pages needs an API key with artifacts:publish';

/** `unpublish` may come in the body or the query: some HTTP clients drop a DELETE body. */
const DeleteArtifactOptionsSchema = z.object({
  unpublish: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional(),
});

/** The body wins over the query; a value that is present but not a boolean is a 400, never a silent false. */
export function wantsUnpublish(req: { body?: unknown; query: Record<string, unknown> }): boolean {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const fromBody = DeleteArtifactOptionsSchema.safeParse(body);
  const fromQuery = DeleteArtifactOptionsSchema.safeParse({ unpublish: req.query.unpublish });
  if (!fromBody.success || !fromQuery.success) throw new BadRequestError('unpublish must be true or false');
  return fromBody.data.unpublish ?? fromQuery.data.unpublish ?? false;
}

// Gated per verb below: the route-level scopes admit read keys for the GET.
const handler = baseApi({ requiredScopes: [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.WRITE_NOTEBOOKS] })
  /**
   * GET /api/artifacts/[id]
   * Get artifact by ID with optional version and content parameters
   */
  .get(
    asyncHandler<{}, unknown, unknown, { id: string }>(async (req, res) => {
      const userId = req.user?.id;
      const artifactId = req.query.id;

      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      if (!artifactId) {
        throw new BadRequestError('Invalid artifact ID');
      }

      const {
        includeContent: includeContentParam,
        includeVersions: includeVersionsParam,
        includeSource: includeSourceParam,
        version: versionParam,
      } = req.query as {
        id: string;
        includeContent?: string;
        includeVersions?: string;
        includeSource?: string;
        version?: string;
      };

      const includeContent = includeContentParam === 'true';
      const includeVersions = includeVersionsParam === 'true';
      const version = versionParam ? parseInt(versionParam, 10) : undefined;

      // A denied read is a 404 like a missing artifact: a 401 here would sign the SPA out (the
      // client treats 401 as an expired session) when a user opens someone else's /artifacts/$id.
      const result = await hideArtifactDenial(
        artifactService.get(
          userId,
          {
            id: artifactId,
            includeContent: includeContent !== false, // Default to true for backward compatibility
            includeVersions,
            version,
          },
          {
            db: {
              artifacts: artifactRepository,
              artifactContents: artifactContentRepository,
              artifactVersions: artifactVersionRepository,
            },
          }
        )
      );

      // The detail page names the notebook or project, as the library list does. The resolver names a
      // source only for a caller who can read it. A shared reader gets it only when it is named: "exists,
      // no name" would point them at a notebook they cannot open. A public reader's view carries no source.
      if (includeSourceParam === 'true' && result.access !== 'public') {
        const { resolveArtifactSource } = await import('@server/services/artifacts/artifactListReaders');
        const source = await resolveArtifactSource(userId, result.artifact);
        if (result.access === 'owner' || source.name !== null) return res.json({ ...result, source });
      }

      return res.json(result);
    })
  )
  /**
   * PUT /api/artifacts/[id]
   * Update artifact
   */
  .put(
    asyncHandler<{}, unknown, unknown, { id: string }>(async (req, res) => {
      assertApiKeyScope(req, [ApiKeyScope.WRITE_NOTEBOOKS], NOTEBOOKS_WRITE_REQUIRED);
      const userId = req.user?.id;
      const artifactId = req.query.id;

      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      if (!artifactId) {
        throw new BadRequestError('Invalid artifact ID');
      }

      const validatedData = UpdateArtifactSchema.parse(req.body);
      await enforceExposureCeiling(
        requestExposureCeiling(req),
        'Sharing this artifact',
        artifactShareAudience(userId, validatedData)
      );

      const result = await artifactService.update(userId, { id: artifactId, ...validatedData }, { db: ARTIFACT_DB });

      return res.json(result);
    })
  )
  /**
   * DELETE /api/artifacts/[id]
   * Soft delete artifact. With `unpublish`, a key with an exposure ceiling gets 202 needs_confirmation for
   * one page at a time; nothing is deleted, so retry after each approval until it answers 200.
   */
  .delete(
    asyncHandler<{}, unknown, unknown, { id: string; unpublish?: string }>(async (req, res) => {
      assertApiKeyScope(req, [ApiKeyScope.WRITE_NOTEBOOKS], NOTEBOOKS_WRITE_REQUIRED);
      const user = req.user;
      const userId = user?.id;
      const artifactId = req.query.id;

      if (!user || !userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      if (!artifactId) {
        throw new BadRequestError('Invalid artifact ID');
      }

      const unpublish = wantsUnpublish(req);
      if (unpublish) assertApiKeyScope(req, [ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.ADMIN], PUBLISH_REQUIRED);

      // Loaded on delete only, so the route's other methods do not pull in bundle storage.
      const { revokeAppAdapters } = await import('@bike4mind/server-utils/installedApps/installedAppAdapters');
      const managePages = unpublish ? await import('@server/services/publish/managePublishedPages') : null;
      try {
        const result = await artifactService.delete(
          userId,
          { id: artifactId, hardDelete: false },
          {
            db: {
              artifacts: artifactRepository,
            },
            installedApps: revokeAppAdapters(),
            ...(managePages && {
              livePages: {
                unpublish: (id: string) =>
                  managePages.unpublishArtifactPages({
                    user,
                    logger: req.logger,
                    artifactId: id,
                    credential: publicationCredential(req),
                  }),
              },
            }),
          }
        );
        return res.json(result);
      } catch (error) {
        if (managePages?.isManagePublishedPageError(error)) {
          return res.status(error.statusCode).json(managePages.toLegacyErrorBody(error));
        }
        throw error;
      }
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
