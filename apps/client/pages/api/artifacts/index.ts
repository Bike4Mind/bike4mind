import {
  ApiKeyScope,
  ARTIFACTS_DISABLED_ERROR,
  ArtifactAccessLevelSchema,
  ArtifactListSortBySchema,
  ArtifactLiveStatusFilterSchema,
  ArtifactTypeSchema,
  queryBool,
  readExperimentalFeaturePreference,
} from '@bike4mind/common';
import { artifactService } from '@bike4mind/services';
import {
  adminSettingsRepository,
  artifactRepository,
  artifactContentRepository,
  artifactVersionRepository,
} from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { artifactLiveStateReader, artifactSourceReader } from '@server/services/artifacts/artifactListReaders';
import { artifactLibraryQuery } from '@server/services/artifacts/artifactLibraryQuery';
import { baseApi } from '@server/middlewares/baseApi';
import { respond } from '@server/utils/respond';
import { artifactShareAudience, enforceExposureCeiling, requestExposureCeiling } from '@server/sharing/exposureCeiling';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { resolveUserArtifactGate } from '@bike4mind/server-utils/utils/artifactGate';
import { createArtifactSourceRefsGuard } from '@bike4mind/server-utils/utils/artifactSourceRefsGuards';
import { resolveActiveOrg } from '@bike4mind/server-utils/utils/resolveActiveOrg';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import type { Request } from 'express';
import { z } from 'zod';
import qs from 'qs';

const ListArtifactsSchema = z.object({
  limit: z.coerce.number().min(1).max(100).prefault(20),
  offset: z.coerce.number().min(0).prefault(0),
  sortBy: ArtifactListSortBySchema.prefault('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).prefault('desc'),
  includeDeleted: queryBool,
  // Repeat the param to match any of several: `type=code&type=python`.
  type: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  status: z.enum(['draft', 'review', 'published', 'archived']).optional(),
  visibility: z.enum(['private', 'project', 'organization', 'public']).optional(),
  projectId: z.string().optional(),
  sessionId: z.string().optional(),
  // A plain string: qs.parse turns `identifier[$ne]=x` into an object, which this rejects.
  identifier: z.string().min(1).optional(),
  tags: z.array(z.string()).prefault([]),
  excludeTags: z.array(z.string()).prefault([]),
  search: z.string().optional(),
  liveStatus: ArtifactLiveStatusFilterSchema.optional(),
  access: z.union([ArtifactAccessLevelSchema, z.array(ArtifactAccessLevelSchema).min(1)]).optional(),
  facets: queryBool,
  // Merge in the live pages with no artifact row and order live first; the web library sends it.
  includePages: queryBool,
});

const CreateArtifactSchema = z.object({
  id: z.string().optional(),
  type: ArtifactTypeSchema,
  title: z.string().min(1).max(255),
  description: z.string().max(1000).optional(),
  content: z.string().min(1),
  projectId: z.string().optional(),
  organizationId: z.string().optional(),
  visibility: z.enum(['private', 'project', 'organization', 'public']).prefault('private'),
  tags: z.array(z.string().max(50)).max(20).prefault([]),
  versionTag: z.string().max(100).optional(),
  sourceQuestId: z.string().optional(),
  sessionId: z.string().optional(),
  parentArtifactId: z.string().optional(),
  identifier: z.string().optional(),
  permissions: z
    .object({
      canRead: z.array(z.string()).prefault([]),
      canWrite: z.array(z.string()).prefault([]),
      canDelete: z.array(z.string()).prefault([]),
      isPublic: z.boolean().prefault(false),
      inheritFromProject: z.boolean().prefault(true),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).prefault({}),
});

// The answer to a create whose id the caller already saved: enough to identify the row, never its
// permissions, owner, or metadata.
const ExistingArtifactResponseSchema = z.object({
  artifact: z.object({
    id: z.string(),
    type: z.string(),
    title: z.string(),
    version: z.number(),
    identifier: z.string().nullish(),
    sessionId: z.string().nullish(),
  }),
});

/**
 * Whether a create is a model-authored row rather than something the user hand-wrote.
 *
 * Only the AI-authored writes honor the artifact opt-out. Deliberately keyed on `aiGenerated`, which
 * only `artifactPersistence.ts` sets: the artifact editor and the Knowledge viewer's create-on-404
 * fallbacks build their metadata from scratch, so a user who turned artifacts off can still author
 * one by hand - the preference withdraws a feature, it does not seal the collection.
 *
 * Scoped to POST on purpose. The PUT path forwards an existing artifact's metadata verbatim, so the
 * same check there would block a user's own edit of a row generated back when the flag was on.
 */
function isAiAuthoredCreate(metadata: Record<string, unknown>): boolean {
  return metadata.aiGenerated === true;
}

/**
 * Whether this user's model-authored artifacts may be persisted at all.
 *
 * Chat mode parses the finished quest in the BROWSER and posts the rows itself, so this route is the
 * only server-side point where that write can be refused. Without it the preference gated the
 * emission prompt and the extraction but not the durable row, and a fenced HTML block the fallback
 * parser promoted still landed in the collection for a caller who had opted out.
 */
async function areUserArtifactsEnabled(user: Express.User): Promise<boolean> {
  const [adminEnableArtifacts, adminEnableArtifactsDefault] = await Promise.all([
    adminSettingsRepository.getSettingsValue('EnableArtifacts'),
    adminSettingsRepository.getSettingsValue('EnableArtifactsDefault'),
  ]);
  return resolveUserArtifactGate({
    adminEnableArtifacts,
    adminEnableArtifactsDefault,
    userPreference: readExperimentalFeaturePreference(user, 'enableArtifacts'),
  });
}

const handler = baseApi({
  requiredScopes: [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  /**
   * GET /api/artifacts
   * List artifacts with filtering and pagination
   */
  .get(
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const queryParams = qs.parse(req.query as any);
      const validatedParams = ListArtifactsSchema.parse(queryParams);

      const result = await artifactService.list(userId, validatedParams, {
        db: {
          artifacts: artifactRepository as any,
        },
        liveState: artifactLiveStateReader,
        sources: artifactSourceReader,
        library: artifactLibraryQuery,
      });

      return res.json(result);
    })
  )
  /**
   * POST /api/artifacts
   * Create a new artifact
   */
  .post(
    asyncHandler(async (req, res) => {
      // Gated per verb: the route-level scopes above admit read keys for the GET.
      assertApiKeyScope(
        req,
        [ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.ADMIN],
        'This API key is read-only for notebooks; notebooks:write is required',
        { grandfatherLegacyKeys: true }
      );
      const user = req.user;
      const userId = user?.id;
      if (!user || !userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const validatedData = CreateArtifactSchema.parse(req.body);
      await enforceExposureCeiling(
        requestExposureCeiling(req),
        'Sharing this artifact',
        artifactShareAudience(userId, validatedData)
      );

      validatedData.organizationId = await resolveActiveOrg(req as Request, validatedData.organizationId);

      if (isAiAuthoredCreate(validatedData.metadata) && !(await areUserArtifactsEnabled(user))) {
        return res.status(403).json({ error: ARTIFACTS_DISABLED_ERROR });
      }

      let result;
      try {
        result = await artifactService.create(userId, validatedData, {
          assertSourceRefsAccessible: createArtifactSourceRefsGuard(user),
          db: {
            artifacts: artifactRepository as any,
            artifactContents: artifactContentRepository as any,
            artifactVersions: artifactVersionRepository as any,
          },
        });
      } catch (err: unknown) {
        // Every open client of a notebook saves the same reply under the same id (see
        // getArtifactTimestamp), so a duplicate id means another client already saved it.
        if (!isDuplicateKeyError(err) || !validatedData.id) {
          throw err;
        }
        const existing = await artifactRepository.findOne({ id: validatedData.id });
        if (existing && existing.userId === userId && !existing.deletedAt) {
          return respond(res, ExistingArtifactResponseSchema, { artifact: existing });
        }
        // Someone else's row, or the winning write has not reached the artifact row yet.
        return res.status(409).json({ error: 'An artifact with this id already exists' });
      }

      return res.status(201).json(result);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
