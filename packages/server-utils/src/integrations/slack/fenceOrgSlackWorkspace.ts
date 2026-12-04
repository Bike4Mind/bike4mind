import type { mongo } from 'mongoose';
import { ConflictError, type IOrgSlackWorkspaceDocument } from '@bike4mind/common';
import { OrgSlackWorkspace } from '@bike4mind/database/models/infra/integrations/OrgSlackWorkspaceModel';

/** Serializes connection changes with grants; the caller must keep its DB writes in this session. */
export async function fenceOrgSlackWorkspace(
  workspace: IOrgSlackWorkspaceDocument,
  session: mongo.ClientSession
): Promise<void> {
  const version = '__v' in workspace ? workspace.__v : undefined;
  if (version != null && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) {
    throw new ConflictError('The Slack connection changed. Refresh and try again.');
  }
  const result = await OrgSlackWorkspace.updateOne(
    {
      _id: workspace.id,
      organizationId: workspace.organizationId,
      slackTeamId: workspace.slackTeamId,
      enabled: workspace.enabled,
      __v: version ?? null,
    },
    typeof version === 'number' ? { $inc: { __v: 1 } } : { $set: { __v: 0 } },
    { session, runValidators: true, timestamps: false }
  );
  if (result.matchedCount !== 1) {
    throw new ConflictError('The Slack connection changed. Refresh and try again.');
  }
}
