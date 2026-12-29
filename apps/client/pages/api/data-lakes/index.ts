import { refuseMcpKeyLakeJoin } from '@server/dataLakes/mcpKeyLakeJoin';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { baseApi } from '@server/middlewares/baseApi';
import {
  DATA_LAKE_READ_SCOPES,
  assertDataLakeShareScope,
  assertDataLakeWriteScope,
} from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { withTransaction } from '@bike4mind/db-core';
import { createDataLake } from '@bike4mind/services/dataLakeService/createDataLake';
import { listAllDataLakes, listDataLakes } from '@bike4mind/services/dataLakeService/listDataLakes';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeProposalRepository } from '@bike4mind/database/models/ai/DataLakeProposalModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { fallbackLakeSettingsRepository } from '@bike4mind/database/models/infra/ops/FallbackLakeSettingModel';
import { orgGitHubLakeConnectionRepository } from '@bike4mind/database/models/infra/integrations/OrgGitHubLakeConnectionModel';
import {
  CreateDataLakeRequestInput,
  BadRequestError,
  ForbiddenError,
  dataLakeConfigListResponseSchema,
  dataLakeResponseSchema,
  type ManageableDataLakeConfig,
} from '@bike4mind/common';
import { Request } from 'express';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { respond } from '@server/utils/respond';
import { resolveLakeListRetrievalScope } from '@server/dataLakes/resolveLakeListRetrievalScope';
import { labelLakeRetrievability } from '@server/dataLakes/labelLakeRetrievability';
import { labelLakeAccessReasons } from '@server/dataLakes/lakeAccessReason';
import { resolveLakeAccessReasonCaller } from '@server/dataLakes/resolveLakeAccessReasonCaller';
import { resolvePanelLakes } from '@server/dataLakes/resolvePanelLakes';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { resolveActiveOrg } from '@bike4mind/server-utils/utils/resolveActiveOrg';
import { assertLakePlanAllowed } from '@server/entitlements/lakePlanGate';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';

const handler = baseApi({ requiredScopes: DATA_LAKE_READ_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  // GET /api/data-lakes - list accessible data lakes
  .get(async (req: Request, res) => {
    const ctx = await toAccessContext(req);
    // The `users` adapter labels lakes the caller does not own with the creator's name: the
    // manager list is "lakes I can reach", not "lakes I own": org lakes, lakes shared with the
    // caller, others' public lakes (with lake follow on, only those the caller follows or reaches
    // another way) and, for an admin, every tenant's lakes surface here. So a not-own lake is
    // marked to prevent an admin from managing someone else's by mistake.
    const db = {
      dataLakes: dataLakeRepository,
      users: userRepository,
      // Grant repo: makes isOwn/canManage labels grant-aware and surfaces a transferred/granted lake.
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      // Settings repo: read-time grant cutover flag (#1673). Keeps the list in lockstep with the
      // single gate - reader-granted lakes list only once EnforceLakeReadGrants is on (report-only off).
      settings: adminSettingsRepository,
      // Static (registry) lakes' admin-settable session-default overlay (groundingMode,
      // preferredSystemPromptId, systemPrompt). Only ever consulted on the admin
      // (listAllDataLakes) branch below.
      fallbackLakeSettings: fallbackLakeSettingsRepository,
      // Proposal repo: puts a pending-review count on each lake the caller can manage (#1671). This is
      // the queue's only discovery surface - without it a reviewer has to open a lake's settings to
      // learn whether anything is waiting, which nobody does unprompted.
      dataLakeProposals: dataLakeProposalRepository,
      // GitHub binding per pending-connect lake, flag-free, so the finish-connect banner can rule a
      // bound repository out while EnableDataLakeGitHub is off.
      gitHubLakeConnections: orgGitHubLakeConnectionRepository,
      // Org repo: resolves the org-admin rung of `canPreauthorize` for an admin caller, whose
      // ctx.administeredOrgIds is deliberately zeroed. Without it that rung goes dark on this list.
      organizations: organizationRepository,
    };
    // `?preauthorizableFor=<userId>` labels `canPreauthorize` for that user instead of the caller,
    // so the admin key-mint picker can offer exactly the lakes the mint route will accept (#2945).
    // The row set is unchanged either way - only the admission label moves.
    // Every PRESENT value is screened, and anything but one well-formed id is refused rather than
    // dropped: a silently ignored param answers with the CALLER's admission labels, which is the
    // exact mislabeling this parameter exists to remove, and the caller only learns of it as a 400
    // from the mint route much later. So `!== undefined` rather than truthiness (a bare
    // `?preauthorizableFor=` is a present, empty string) and a typeof test that rejects the
    // array express hands back for a repeated `?a=1&a=2`, instead of letting it fall through.
    const rawPreauthorizableFor = req.query.preauthorizableFor;
    let preauthorizeForUserId: string | undefined;
    if (rawPreauthorizableFor !== undefined) {
      if (!ctx.isAdmin) {
        throw new ForbiddenError('preauthorizableFor is admin-only');
      }
      // Unchecked, a malformed id reaches the org-admin lookup as a CastError and surfaces as a 500.
      if (typeof rawPreauthorizableFor !== 'string' || !isValidObjectId(rawPreauthorizableFor)) {
        throw new BadRequestError('preauthorizableFor must be a single user id');
      }
      preauthorizeForUserId = rawPreauthorizableFor;
    }

    // Admins see all data lakes; non-admins see only those they can access (owner/org/tag).
    // The `retrievable` label is opt-in (it costs a second lake/grant resolution) and must not break
    // the list, so a label failure degrades to unlabeled rows. Contract: DataLakeRetrievabilityLabel.
    const includeRetrievability = req.query.includeRetrievability === 'true';
    // `?scope=panel` is the workspace panel's list: member reach even for an admin (see resolvePanelLakes).
    const rawScope = req.query.scope;
    if (rawScope !== undefined && rawScope !== 'panel') {
      throw new BadRequestError('scope must be "panel"');
    }
    const panelScope = rawScope === 'panel';
    if (panelScope && preauthorizeForUserId !== undefined) {
      throw new BadRequestError('scope=panel cannot be combined with preauthorizableFor');
    }
    const [dataLakes, retrievalScope] = await Promise.all([
      panelScope
        ? resolvePanelLakes(req, db)
        : ctx.isAdmin
          ? listAllDataLakes(ctx, { db, logger: req.logger, preauthorizeForUserId })
          : listDataLakes(ctx, { db, logger: req.logger }),
      includeRetrievability
        ? resolveLakeListRetrievalScope(req, req.query.sessionId).catch((err: unknown) => {
            req.logger.warn('data-lakes list: retrieval scope unavailable, rows left unlabeled', { err });
            return null;
          })
        : null,
    ]);

    // Admins keep the unfiltered list and no reason label (the admin branch is "every lake").
    let rows: ManageableDataLakeConfig[] = dataLakes;
    if (!ctx.isAdmin && !panelScope) {
      const { caller, followedLakeIds } = await resolveLakeAccessReasonCaller(ctx, req.logger);
      rows = labelLakeAccessReasons(dataLakes, caller, followedLakeIds !== undefined);
    }

    return respond(res, dataLakeConfigListResponseSchema, {
      data: retrievalScope ? labelLakeRetrievability(rows, retrievalScope) : rows,
    });
  })
  // POST /api/data-lakes - create a new data lake
  .post(async (req: Request, res) => {
    assertDataLakeWriteScope(req);
    const userId = req.user.id;
    const params = CreateDataLakeRequestInput.parse(req.body);
    const { isAdmin } = await toAccessContext(req);
    if (params.ownerKind === 'platform' && !isAdmin) {
      throw new ForbiddenError('Only an administrator can create a platform lake');
    }
    // Same rule as the PUT: a readership gate field needs the share scope.
    if (params.requiredUserTag !== undefined || params.requiredEntitlement !== undefined) {
      assertDataLakeShareScope(req);
    }

    // Scope to the caller's active account-switcher org (sent in the body), authorization-
    // validated against their memberships first - never trusted as-is. Undefined -> personal.
    const organizationId =
      params.ownerKind === 'platform' ? undefined : await resolveActiveOrg(req, params.organizationId);
    // A prefix on an org lake makes every matching file of the owner readable by the org at once.
    if (params.fileTagPrefix && organizationId) refuseMcpKeyLakeJoin(req.apiKeyInfo);
    await assertLakePlanAllowed(req, organizationId);

    const create = () =>
      createDataLake(
        userId,
        params,
        {
          db: {
            dataLakes: dataLakeRepository,
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
            users: userRepository,
            ...lakeConfigAuditDb,
          },
          logger: req.logger,
        },
        organizationId,
        lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo),
        { isAdmin, ...(params.ownerKind ? { ownerKind: params.ownerKind } : {}) }
      );
    // A platform lake must not be left ownerless, so its principal grant rolls the row back on failure.
    // Personal and org creates keep the best-effort owner-grant seed.
    const dataLake = params.ownerKind === 'platform' ? await withTransaction(create) : await create();

    await recordRequestFeatureUsed(req, 'data_lake_created');
    return respond(res, dataLakeResponseSchema, dataLake, 201);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
