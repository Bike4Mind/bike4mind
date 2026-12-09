import type { Request } from 'express';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { listDataLakes } from '@bike4mind/services/dataLakeService/listDataLakes';
import { labelLakeAccessReasons } from '@server/dataLakes/lakeAccessReason';
import { resolveLakeAccessReasonCaller } from '@server/dataLakes/resolveLakeAccessReasonCaller';

type ListDb = Parameters<typeof listDataLakes>[1]['db'];

/**
 * The lakes the workspace panel shows: what the caller reaches as a MEMBER (an admin gets no
 * cross-tenant reach), minus public lakes they do not follow while follow is on.
 *
 * Only ever a filter of `resolveAccessibleLakes`, which gates content reads and stays untouched.
 */
export async function resolvePanelLakes(req: Request, db: ListDb) {
  const ctx = await toMemberAccessContext(req);
  const lakes = await listDataLakes(ctx, { db, logger: req.logger });
  const { caller, followedLakeIds } = await resolveLakeAccessReasonCaller(ctx, req.logger);
  return labelLakeAccessReasons(lakes, caller, followedLakeIds !== undefined);
}
