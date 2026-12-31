import { ApiKeyScope } from '@bike4mind/common';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { baseApi } from '@server/middlewares/baseApi';
import { listPublishedPages } from '@server/services/publish/listPublishedPages';
import { findOfficialPost } from '@server/services/publish/findOfficialPost';
import { publicationCredential } from '@server/publish/publicationCredential';

/**
 * GET /api/publish/artifacts - list artifacts visible to the caller.
 * Non-admins see their own + public + their org/project-visible artifacts
 * (buildListVisibilityFilter), minus other owners' rows whose owner is banned, suspended or gone
 * (excludeNonLiveOwners, the check serve applies per request); admins see everything. Summary fields only.
 *
 * Query params (all optional):
 *   mine, sourceArtifactId  - scoping, as before
 *   sourceMessageId         - owner-scoped lookup of the caller's publication of one chat reply
 *   includeConverted        - with a source: also the caller's page of it that became an official post, so the share
 *                             dialog updates that post. Off by default: Unpublish leaves official posts alone.
 *   q                       - substring match on title + description (the STORED title; see
 *                             replyTitleBody below for how a reply row's displayed title can differ)
 *   kind, visibility, gate, comments, tag - facet filters
 *   sort                    - newest (default) | oldest | views | versions | updated | title
 *   facets                  - 'true' to also compute the facet counts, in a second aggregation.
 *                             OFF by default, and only honoured together with `mine`: they are
 *                             group-bys with no allowDiskUse over the caller's whole scope, the
 *                             existence check the profile screen makes (limit=1) has no use for
 *                             them, and the only caller that wants them is owner-scoped anyway.
 *   officialOrgId           - with `slug` (plus `sourceArtifactId`) or `sourceMessageId`: only the official post that
 *                             publishing that source as this organization would update, as { publicId, commentPolicy,
 *                             discoverable } (findOfficialPost). Empty for a caller who may not publish
 *                             as it. Every other param is ignored.
 *   limit, skip             - paging. `limit` defaults to LIST_DEFAULT_LIMIT so callers written
 *                             before paging existed keep their previous behaviour.
 *
 * Always returns `total` alongside the page, which is what lets a caller tell a full page
 * from a truncated list - the previous hard `$limit: 200` with no count meant the
 * management tab silently stopped showing the oldest artifacts past that mark.
 *
 * On `mine`, each row the caller owns carries `thumbnailUrl` (a short-lived presigned GET, stable
 * within a signing window so the browser can cache it; see thumbnailUrl.ts) once its owner-only
 * thumbnail has rendered. No other listing, and no other route, ever exposes one.
 *
 * DELETE /api/publish/artifacts?sourceArtifactId=<id> - take down every live page the caller owns
 * that was published from one library artifact, however many there are (unpublishArtifactPages, the
 * same path DELETE /api/artifacts/[id]?unpublish=true takes). `sourceArtifactId` is required, so
 * the verb never reaches past one artifact. Returns `{ unpublished }`, the number of pages taken down.
 * A key with an exposure ceiling gets 202 needs_confirmation for one page per call: retry after each
 * approval until it answers 200.
 */

const PUBLISH_REQUIRED = 'Taking down live pages needs an API key with artifacts:publish';

const optionalInt = (value: unknown): number | undefined => {
  const parsed = parseInt(String(value ?? ''), 10);
  return Number.isNaN(parsed) ? undefined : parsed;
};
const optionalString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

const handler = baseApi({
  requiredScopes: [ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get(async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { query } = req;
    const officialOrgId = optionalString(query.officialOrgId);
    if (officialOrgId) {
      const slug = optionalString(query.slug);
      const messageId = optionalString(query.sourceMessageId);
      if (!slug && !messageId) {
        return res.status(400).json({ error: 'officialOrgId needs slug or sourceMessageId' });
      }
      const post = await findOfficialPost({
        organizationId: officialOrgId,
        userId: String(req.user.id),
        source: slug ? { slug, artifactId: optionalString(query.sourceArtifactId) } : { messageId: messageId! },
      });
      return res.status(200).json({ artifacts: post ? [post] : [] });
    }
    const result = await listPublishedPages({
      user: req.user,
      sourceArtifactId: optionalString(query.sourceArtifactId),
      sourceMessageId: optionalString(query.sourceMessageId),
      includeConverted: query.includeConverted === 'true',
      mine: query.mine === 'true' || query.mine === '1',
      facets: query.facets === 'true' || query.facets === '1',
      limit: optionalInt(query.limit),
      skip: optionalInt(query.skip),
      q: optionalString(query.q),
      kind: optionalString(query.kind),
      visibility: optionalString(query.visibility),
      gate: optionalString(query.gate),
      comments: optionalString(query.comments),
      tag: optionalString(query.tag),
      sort: optionalString(query.sort),
    });
    return res.status(200).json({
      artifacts: result.items,
      total: result.total,
      limit: result.limit,
      skip: result.skip,
      facets: result.facets,
    });
  })
  .delete(async (req, res) => {
    // Route-level grandfathering would let a legacy key through; this verb never had a legacy caller.
    assertApiKeyScope(req, [ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.ADMIN], PUBLISH_REQUIRED);
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const sourceArtifactId = optionalString(req.query.sourceArtifactId);
    if (!sourceArtifactId) {
      return res.status(400).json({ error: 'sourceArtifactId is required' });
    }
    // Loaded on DELETE only: it reaches the database root barrel, which the list GET must not load.
    const managePages = await import('@server/services/publish/managePublishedPages');
    try {
      const unpublished = await managePages.unpublishArtifactPages({
        user: req.user,
        logger: req.logger,
        artifactId: sourceArtifactId,
        credential: publicationCredential(req),
      });
      return res.status(200).json({ unpublished });
    } catch (error) {
      if (managePages.isManagePublishedPageError(error)) {
        return res.status(error.statusCode).json(managePages.toLegacyErrorBody(error));
      }
      throw error;
    }
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
