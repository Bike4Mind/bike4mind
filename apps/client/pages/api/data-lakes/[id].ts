import { baseApi } from '@server/middlewares/baseApi';
import {
  DATA_LAKE_READ_SCOPES,
  assertDataLakeShareScope,
  assertDataLakeWriteScope,
} from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { dataLakeService } from '@bike4mind/services';
import {
  withTransaction,
  dataLakeRepository,
  dataLakeBatchRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
  fabFileChunkRepository,
  adminSettingsRepository,
  dataLakeProposalRepository,
} from '@bike4mind/database';
import { FabFileChunkSearchIndex } from '@bike4mind/fab-pipeline';
import { selfHostOpenSearchEnabled } from '@bike4mind/db-core';
import {
  UpdateDataLakeRequestInput,
  dataLakeResponseSchema,
  dataLakeWithViewerResponseSchema,
} from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { respond } from '@server/utils/respond';
import { resolveLakeAccessReasonCaller } from '@server/dataLakes/resolveLakeAccessReasonCaller';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { isSessionActivatablePromptId } from '@bike4mind/server-utils/utils/sessionActivatablePrompts';
import { disableDriveConnectionForLake } from '@bike4mind/server-utils/integrations/google/drive/common';
import { disableGitHubConnectionForLake } from '@bike4mind/server-utils/integrations/github/dataLake/githubLakeConnection';

// The canonical single READ gate observes the read-time grant cutover (#1673): its assertLakeAccess
// call is wired with the settings repo + a logger, so a persisted reader grant resolves into the
// read decision while EnforceLakeReadGrants is on, and is emitted as a [lakeReadGrantCutover] diff
// line if an operator turns the setting back off (report-only).
const readGateLogger = new Logger({ metadata: { handler: 'dataLakeReadGate' } });

/**
 * Undefined everywhere except self-host OpenSearch (see ports.ts) - Atlas's vector index lives
 * on the FabFileChunk collection itself, so removing chunks there already removes it; only a
 * genuinely separate store needs this port wired.
 */
const retrievalIndex = () =>
  selfHostOpenSearchEnabled()
    ? dataLakeService.openSearchRetrievalIndex({
        db: { fabFileChunks: fabFileChunkRepository },
        searchIndex: FabFileChunkSearchIndex,
      })
    : undefined;

const handler = baseApi({ requiredScopes: DATA_LAKE_READ_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  // GET /api/data-lakes/:id - get a single data lake (by ObjectId or slug)
  .get(async (req: Request, res) => {
    const { id } = req.query as { id: string };
    const ctx = await toAccessContext(req);
    // Single shared gate: resolves the lake and asserts owner/org/tag access,
    // denying with a not-found-style error so existence isn't disclosed.
    const dataLake = await dataLakeService.assertLakeAccess(id, ctx, {
      db: {
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        settings: adminSettingsRepository,
      },
      logger: readGateLogger,
    });
    // Read access is wider than manage (org members, gate holders, and anyone at all for a
    // published lake), so strip the editor-only fields before serializing the raw document. Load
    // the lake's grants so a curator / transferred owner (not just the creator/admin) still gets
    // the full editor document.
    const grants = await dataLakeService.loadActiveLakeGrants(dataLake, {
      db: { dataLakeAccessGrants: dataLakeAccessGrantRepository },
    });
    const redacted = dataLakeService.redactLakeForActor(dataLake, ctx, grants);
    // The admin list carries no access reason, so an admin skips the caller-side reads too.
    const reasonInputs = ctx.isAdmin ? undefined : await resolveLakeAccessReasonCaller(ctx, readGateLogger);
    const viewer = await dataLakeService.loadLakeViewer(dataLake, ctx, grants, {
      proposals: dataLakeProposalRepository,
      reasonCaller: reasonInputs?.caller,
      followedLakeIds: reasonInputs?.followedLakeIds ? new Set(reasonInputs.followedLakeIds) : undefined,
    });

    // A registry lake has no document, so it has no persisted `fileCount`/`totalSizeBytes` to
    // serialize - the fields were simply absent, while this same lake's /articles reported a real
    // total. Compute them live off the SAME membership scope /articles resolves, so the two agree.
    // Only the registry arm needs this: a DB lake carries stats maintained by recomputeLakeStats.
    //
    // Degrades to the un-augmented lake rather than failing the read: a stats aggregate is
    // supporting detail on this endpoint, and a lake that cannot be opened at all is much worse
    // than one whose counts are briefly missing. Logged so it is not silent.
    if (dataLakeService.isFallbackLake(dataLake)) {
      // respond() stays outside the try: a response-boundary failure is a 500, not a stats outage.
      let stats: { fileCount: number; totalSizeBytes: number } | undefined;
      try {
        stats = await fabFileRepository.computeDataLakeStats(dataLakeService.registryMembershipScope(dataLake));
      } catch (error) {
        // `.error` not `.warn`, since a stats-lookup failure here is worth surfacing at error
        // level even though the endpoint still succeeds. `err` is the message, not the raw
        // Error, so it stays out of Logger's metadata-lifting and reads as plain text.
        req.logger?.error('[dataLakes] registry lake stats unavailable; returning lake without counts', {
          err: error instanceof Error ? error.message : String(error),
          lakeId: dataLake.id,
        });
      }
      if (stats) {
        return respond(res, dataLakeWithViewerResponseSchema, {
          ...redacted,
          fileCount: stats.fileCount,
          totalSizeBytes: stats.totalSizeBytes,
          viewer,
        });
      }
    }
    return respond(res, dataLakeWithViewerResponseSchema, { ...redacted, viewer });
  })
  // PUT /api/data-lakes/:id - update a data lake (metadata only; not lifecycle)
  .put(async (req: Request, res) => {
    assertDataLakeWriteScope(req);
    const { id } = req.query as { id: string };
    const params = UpdateDataLakeRequestInput.parse(req.body);
    // Setting or clearing a gate field changes who can read the lake, as the visibility route does.
    if (params.requiredUserTag !== undefined || params.requiredEntitlement !== undefined) {
      assertDataLakeShareScope(req);
    }
    // This is the write boundary for a DB LAKE's preferred prompt, and one of two places that owns
    // the session-activatable allowlist - the other is PUT /api/data-lakes/:id/settings, the sibling
    // write path for a STATIC (registry) lake's overlay. Reject a non-activatable id here (fail loud,
    // 400) rather than storing a value the session resolver would silently refuse to inject later.
    // '' is the clear sentinel and passes (falsy), so removing the binding is always allowed.
    // INVARIANT: this route is the ONLY caller of updateDataLake with preferredSystemPromptId - the
    // static-lake path calls updateFallbackLakeSettings instead, a different function entirely, so
    // the two cannot double-write the same document. Each independently repeats this allowlist check
    // (core cannot host it - see the schema comment on preferredSystemPromptId in
    // common/schemas/dataLake); a THIRD write path must repeat it again.
    if (params.preferredSystemPromptId && !isSessionActivatablePromptId(params.preferredSystemPromptId)) {
      throw new BadRequestError(`"${params.preferredSystemPromptId}" is not a valid preferred system prompt`);
    }
    const ctx = await toAccessContext(req);
    // An API-key PUT is attributed to the KEY, with its owner kept findable in the audit row.
    const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo) };

    // Inside a transaction so a grant revoke committing mid-request collides on the lake doc and the
    // retry re-runs the gates against live grants (see the SERIALIZATION note on grantLakeAccess).
    const updated = await withTransaction(async () => {
      // Gate first (org-aware, not-found-style denial) so this write path can't be used
      // to probe existence or act cross-org - consistent with the lifecycle endpoint, including its
      // id-only resolution: a slug skips a deleted lake and would update the next lake sharing it.
      const lake = await dataLakeService.assertLakeAccessById(id, ctx, {
        db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
      });
      dataLakeService.assertLakeWritable(lake);

      return dataLakeService.updateDataLake(actor, lake.id, params, {
        db: {
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          ...lakeConfigAuditDb,
        },
        logger: req.logger,
      });
    });

    return respond(res, dataLakeResponseSchema, updated);
  })
  // DELETE /api/data-lakes/:id - archive a data lake (reversible; full teardown)
  .delete(async (req: Request, res) => {
    assertDataLakeWriteScope(req);
    const { id } = req.query as { id: string };
    const ctx = await toAccessContext(req);
    const lake = await dataLakeService.assertLakeAccessById(id, ctx, {
      db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
    });
    dataLakeService.assertLakeWritable(lake);

    const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo) };
    const archived = await dataLakeService.archiveDataLake(actor, lake.id, {
      db: {
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        batches: dataLakeBatchRepository,
        fabFiles: fabFileRepository,
        fabFileChunks: fabFileChunkRepository,
        ...lakeConfigAuditDb,
      },
      // The SECOND archive door (the lifecycle route is the other) - both ports below have to be
      // wired here too, or archiving through this door leaves the hourly re-sync poll enqueueing
      // ingest for a lake nobody can see, and its chunks still retrievable. See ports.ts.
      retrievalIndex: retrievalIndex(),
      disableDriveConnection: async ({ dataLakeId }) => {
        await disableDriveConnectionForLake(dataLakeId);
      },
      disableGitHubConnection: async ({ dataLakeId }) => {
        await disableGitHubConnectionForLake(dataLakeId);
      },
      logger: req.logger,
    });

    return respond(res, dataLakeResponseSchema, archived);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
