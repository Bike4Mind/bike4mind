import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_READ_SCOPES, assertDataLakeWriteScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import {
  withTransaction,
  dataLakeBatchRepository,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
  adminSettingsRepository,
  scopedSettingsRepository,
} from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import {
  CreateBatchRequestInput,
  dataLakeBatchListResponseSchema,
  dataLakeBatchResponseSchema,
  isLakeIngestable,
} from '@bike4mind/common';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { recordReconcilerForcedTerminal } from '@bike4mind/server-utils/utils/cloudwatch';
import { enqueueTaxonomyAnalysisIfWanted } from '@bike4mind/server-utils/dataLakes/dataLakeBatchProgress';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { resolveRequestPayer } from '@bike4mind/server-utils/billing/resolveRequestPayer';
import { resolveRequestUsageSource } from '@bike4mind/server-utils/utils/resolveRequestUsageSource';
import { respond } from '@server/utils/respond';

const handler = baseApi({ requiredScopes: DATA_LAKE_READ_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  // GET: list batches the user still needs to see - either ingest is in flight, or the
  // background AI-tagging phase is running/awaiting review. These are independent
  // clocks: a batch can be fully 'completed' (ingest) while 'analyzing' (taxonomy), so they
  // are fetched, reconciled, and re-fetched as two separate sets, then merged for the caller.
  .get(async (req: Request, res) => {
    const userId = req.user.id;
    const [ingestActive, taxonomyActive] = await Promise.all([
      dataLakeBatchRepository.findActiveByUserId(userId),
      dataLakeBatchRepository.findActiveTaxonomyByUserId(userId),
    ]);

    // Read-time reconciliation: force non-terminal batches idle past the timeout to a
    // terminal state (guarded), and recompute lake stats from source. The daily
    // dataLakeBatchReconcile cron is the fallback for batches nobody ever opens the list for.
    await dataLakeService.reconcileStuckBatches(ingestActive, dataLakeService.DEFAULT_STUCK_BATCH_TIMEOUT_MS, {
      // Audit repos wired: this reconciler forces terminal the batches that never reached
      // finalizeBatchIfComplete, so it is the only path that can activate those lakes.
      db: {
        dataLakes: dataLakeRepository,
        batches: dataLakeBatchRepository,
        fabFiles: fabFileRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        ...lakeConfigAuditDb,
      },
      logger: console,
      // Forced-terminal is rare, so the awaited emit only costs latency on the exceptional path; the
      // stuck gauge is deliberately omitted here (it belongs on the cron's fixed cadence, not per read).
      // Also backstops the taxonomy enqueue for a batch that never reached upload-complete NOR
      // a terminal chunk/vectorize event (finalizeBatchIfComplete already backstops the latter
      // case) - this is the last resort for a batch that is genuinely stuck, not just one whose
      // upload-complete request happened to fail.
      metrics: {
        emitForcedTerminal: batch =>
          Promise.all([
            recordReconcilerForcedTerminal().catch(() => {}),
            enqueueTaxonomyAnalysisIfWanted(batch, console).catch(() => {}),
          ]).then(() => {}),
      },
    });
    // taxonomyActive is the non-terminal working set only (not the capped/sorted list-response
    // set - see findActiveTaxonomyByUserId), so a batch stuck for hours is never excluded here
    // just because it's not among the user's most-recently-updated attention batches.
    await dataLakeService.reconcileStuckTaxonomy(taxonomyActive, dataLakeService.DEFAULT_STUCK_TAXONOMY_TIMEOUT_MS, {
      db: { batches: dataLakeBatchRepository },
      logger: console,
    });

    const [freshIngestActive, freshTaxonomyAttention] = await Promise.all([
      dataLakeBatchRepository.findActiveByUserId(userId),
      dataLakeBatchRepository.findTaxonomyAttentionByUserId(userId),
    ]);
    // Spread order matters: a batch present in both sets keeps whichever copy is spread last.
    // Both finders currently project the same fields, so this is not load-bearing for shape
    // today, but if that symmetry is ever broken again, freshTaxonomyAttention must stay last.
    const byId = new Map([...freshIngestActive, ...freshTaxonomyAttention].map(b => [b.id, b]));
    return respond(res, dataLakeBatchListResponseSchema, { data: Array.from(byId.values()) });
  })
  // POST: create a new batch
  .post(async (req: Request, res) => {
    assertDataLakeWriteScope(req);
    const userId = req.user.id;
    const data = CreateBatchRequestInput.parse(req.body);

    // Creating a batch opens the lake for uploads - a WRITE. Gate it with the creator/admin
    // check (not just read access) so a read-only member can't inject files into a lake they
    // don't own. Not-found-style denial when the lake isn't even readable; manage-denied when
    // readable but not owned.
    const accessContext = await toAccessContext(req);
    const grantDb = { dataLakeAccessGrants: dataLakeAccessGrantRepository };

    // Resolved before the transaction, and only when AI tagging was asked for, so an upload that spends
    // nothing is never refused over the selected account.
    const taxonomyPayer = data.wantsTaxonomy ? ((await resolveRequestPayer(req)) ?? null) : null;

    // The gates and the create share one transaction so a grant revoke committing mid-request
    // collides on the lake doc and the retry re-reads live grants.
    const outcome = await withTransaction(async () => {
      const dataLake = await dataLakeService.assertLakeWriteAccess(data.dataLakeId, accessContext, {
        db: { dataLakes: dataLakeRepository, ...grantDb },
      });

      if (!isLakeIngestable(dataLake.status)) {
        return { kind: 'not-ingestable' as const, status: dataLake.status };
      }

      // Admission contract (#1680) at the earliest point the intent is known: refusing the BATCH is
      // what makes the refusal legible in the upload UI, rather than letting the user pick files and
      // fail at presign. The files do not exist yet, so the subject is the uploader as owner-to-be.
      // Report-only unless this lake's EnforceLakeAdmission lever is on.
      await dataLakeService.assertLakeAdmission([dataLake], [{ userId }], {
        db: { adminSettings: adminSettingsRepository, scopedSettings: scopedSettingsRepository },
        logger: req.logger,
      });

      // Resolved here because this is the only point that holds the uploader's full access context;
      // the upload History row is written later from a queue handler that has only their user id, so
      // an org or platform admin's upload would otherwise record as `system`.
      const uploaderManageRung =
        dataLakeService.resolveLakeManageRung(
          dataLake,
          accessContext,
          await dataLakeService.loadActiveLakeGrants(dataLake, { db: grantDb })
        ) ?? undefined;

      const created = await dataLakeBatchRepository.create({
        dataLakeId: dataLake.id,
        userId,
        status: 'preparing',
        conflictResolution: data.conflictResolution ?? 'skip',
        totalFiles: data.totalFiles,
        totalSizeBytes: data.totalSizeBytes,
        uploadedFiles: 0,
        chunkedFiles: 0,
        vectorizedFiles: 0,
        failedFiles: 0,
        processingFailedFiles: 0,
        skippedFiles: 0,
        deferredFiles: 0,
        uploadedSizeBytes: 0,
        files: [],
        appliedTags: data.appliedTags || [],
        startedAt: new Date(),
        wantsTaxonomy: data.wantsTaxonomy ?? false,
        taxonomyBilling: {
          organizationId: taxonomyPayer,
          apiKeyId: req.apiKeyInfo?.keyId,
          source: req.apiKeyInfo ? resolveRequestUsageSource(req) : undefined,
        },
        taxonomyStatus: 'none',
        uploaderManageRung,
      });
      // Serializes this write against a concurrent grant revoke - see WRITE-TIME RESIDUAL on `canManageLake`.
      await dataLakeRepository.touchIfStable(dataLake.id);
      return { kind: 'created' as const, batch: created };
    });

    if (outcome.kind === 'not-ingestable') {
      return res.status(400).json({ error: `Cannot create a batch for a data lake in '${outcome.status}' status` });
    }
    const { batch } = outcome;

    // No status write here. Activation is `recomputeLakeStats`'s, keyed on the lake actually
    // having a member file - and `computeDataLakeStats` excludes status:'pending' rows, so a
    // presigned-but-never-uploaded file (client fails outright, or the tab closes before any
    // byte lands) cannot count toward that membership no matter which door recomputes the lake
    // or how long the row survives.
    return respond(res, dataLakeBatchResponseSchema, batch);
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
