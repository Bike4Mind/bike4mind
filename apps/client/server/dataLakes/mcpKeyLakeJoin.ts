import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';

export const MCP_KEY_LAKE_JOIN_REFUSED =
  'An MCP key or connector adds files to a data lake only through POST /api/v1/data-lakes/{id}/files/{file_id} ' +
  '(add_to_lake), which holds an add to a lake others can read for the owner to approve. Do this in the app.';

/**
 * Refuses an MCP key or connector (an exposure-ceiling credential) on a write that can make a file join a data
 * lake by any door other than the owner-gated add (lakeFileConfirmation.ts gateMcpKeyLakeAdd). Call it only on
 * the branch that can join, so the rest of the route keeps working for those keys.
 */
export function refuseMcpKeyLakeJoin(apiKeyInfo: { exposureCeiling?: unknown } | undefined): void {
  if (apiKeyInfo?.exposureCeiling) throw new ForbiddenError(MCP_KEY_LAKE_JOIN_REFUSED);
}
