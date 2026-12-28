import { ORG_ARTIFACT_VERSION_DAYS } from '@bike4mind/common';
import { OrgArtifactModel } from '@bike4mind/database/models/content/OrgArtifactModel';
import { OrgArtifactRoleModel } from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { OrgArtifactVersionModel } from '@bike4mind/database/models/content/OrgArtifactVersionModel';
import { withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import type { PipelineStage } from 'mongoose';
import { orgArtifactEraseCutoff } from './eraseCutoff';
import { deleteOrgArtifactVersions } from './versions';

const DAY_MS = 86_400_000;
const BATCH_SIZE = 100;

/** Erase one copy whose restore window has passed, with its versions and roles. */
async function eraseDeletedCopy(id: string, cutoff: Date): Promise<boolean> {
  return withTransaction(async session => {
    // Conditional, so a copy restored since it was listed is left alone.
    const artifact = await OrgArtifactModel.findOneAndDelete({ _id: id, deletedAt: { $lt: cutoff } }, { session });
    if (!artifact) return false;
    await deleteOrgArtifactVersions(artifact.organizationId, { orgArtifactId: id }, session);
    await OrgArtifactRoleModel.deleteMany({ orgArtifactId: id }).session(session);
    return true;
  });
}

type ExpiredVersions = { orgArtifactId: string; organizationId: string; replacedBy: number };

const expiredVersionStages = ({
  cutoff,
  organizationId,
}: {
  cutoff: Date;
  organizationId?: string;
}): PipelineStage[] => [
  { $match: { createdAt: { $lt: cutoff }, version: { $gt: 1 }, ...(organizationId ? { organizationId } : {}) } },
  {
    $group: {
      _id: '$orgArtifactId',
      organizationId: { $first: '$organizationId' },
      replacedBy: { $max: '$version' },
    },
  },
  {
    $lookup: {
      from: OrgArtifactVersionModel.collection.name,
      let: { replacedBy: '$replacedBy' },
      localField: '_id',
      foreignField: 'orgArtifactId',
      pipeline: [{ $match: { $expr: { $lt: ['$version', '$$replacedBy'] } } }, { $project: { _id: 1 } }],
      as: 'earlier',
    },
  },
  { $match: { 'earlier.0': { $exists: true } } },
];

/**
 * Artifacts with a version that was replaced before `cutoff`. A version's own age is not the test: the one
 * an update replaced yesterday may be a year old, and undoing that update still needs it.
 */
export async function findExpiredOrgArtifactVersions({
  cutoff,
  organizationId,
  limit = BATCH_SIZE,
}: {
  cutoff: Date;
  organizationId?: string;
  limit?: number;
}): Promise<ExpiredVersions[]> {
  return OrgArtifactVersionModel.aggregate<ExpiredVersions>([
    ...expiredVersionStages({ cutoff, organizationId }),
    { $limit: limit },
    { $project: { _id: 0, orgArtifactId: '$_id', organizationId: 1, replacedBy: 1 } },
  ]);
}

/** How many versions `findExpiredOrgArtifactVersions` would lead to deleting, for an organization's estimate. */
export async function countExpiredOrgArtifactVersions(
  organizationId: string,
  cutoff: Date,
  maxTimeMS: number
): Promise<number> {
  const [row] = await OrgArtifactVersionModel.aggregate<{ count: number }>([
    ...expiredVersionStages({ cutoff, organizationId }),
    { $group: { _id: null, count: { $sum: { $size: '$earlier' } } } },
  ]).option({ maxTimeMS });
  return row?.count ?? 0;
}

export const deleteExpiredOrgArtifactVersions = (
  { orgArtifactId, organizationId, replacedBy }: ExpiredVersions,
  session: Parameters<typeof deleteOrgArtifactVersions>[2]
) => deleteOrgArtifactVersions(organizationId, { orgArtifactId, version: { $lt: replacedBy } }, session);

/** Erase copies deleted over 30 days ago, and versions replaced over 90 days ago. */
export async function cleanupOrgArtifacts({
  now = new Date(),
  deadline = Date.now() + 30_000,
  logger = Logger.globalInstance,
}: { now?: Date; deadline?: number; logger?: Logger } = {}): Promise<{
  erased: number;
  versions: number;
  failed: number;
}> {
  const result = { erased: 0, versions: 0, failed: 0 };
  const attempt = async (orgArtifactId: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      result.failed++;
      logger.error('Organization artifact cleanup failed', { orgArtifactId, error });
    }
  };

  const cutoff = orgArtifactEraseCutoff(now);
  const deletedCopies = await OrgArtifactModel.find({ deletedAt: { $lt: cutoff, $type: 'date' } })
    .select('_id')
    .sort({ deletedAt: 1 })
    .limit(BATCH_SIZE)
    .lean();
  for (const { _id } of deletedCopies) {
    if (Date.now() >= deadline) return result;
    await attempt(String(_id), async () => {
      if (await eraseDeletedCopy(String(_id), cutoff)) result.erased++;
    });
  }

  const expired = await findExpiredOrgArtifactVersions({
    cutoff: new Date(now.getTime() - ORG_ARTIFACT_VERSION_DAYS * DAY_MS),
  });
  for (const row of expired) {
    if (Date.now() >= deadline) return result;
    await attempt(row.orgArtifactId, async () => {
      result.versions += await withTransaction(session => deleteExpiredOrgArtifactVersions(row, session));
    });
  }
  return result;
}
