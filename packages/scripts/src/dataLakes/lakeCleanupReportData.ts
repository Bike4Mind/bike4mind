import {
  DataLakeModel,
  DataLakeAccessGrantModel,
  FabFile,
  LakeFollow,
  User,
  buildDataLakeMembershipFilter,
} from '@bike4mind/database';
import { GITHUB_LAKE_PLACEHOLDER_NAME } from '@bike4mind/common';

// Standing and ephemeral e2e accounts both end in -e2e@test.com, or carry -e2e on the username when emailless
// (apps/client/pages/api/test/create-user.ts).
const E2E_EMAIL_PATTERN = /-e2e@test\.com$/i;
const E2E_USERNAME_PATTERN = /-e2e$/i;

export type OwnerTag = 'e2e-email' | 'e2e-username' | 'other';
export type LakeCleanupReason = 'placeholder' | 'test-account';

export type LakeCleanupRow = {
  id: string;
  name: string;
  status: string;
  reasons: LakeCleanupReason[];
  ownerTag: OwnerTag;
  fileCount: number;
  ageDays: number;
  followerCount: number;
  grantCount: number;
  coTaggedFileCount: number;
};

const ownerTagOf = (owner: { email?: string | null; username?: string | null } | undefined): OwnerTag => {
  if (owner?.email && E2E_EMAIL_PATTERN.test(owner.email)) return 'e2e-email';
  if (owner?.username && E2E_USERNAME_PATTERN.test(owner.username)) return 'e2e-username';
  return 'other';
};

/**
 * Read-only: finds placeholder lakes (the sweep's conditions without the age cutoff) and lakes owned by
 * test accounts, with the numbers needed to weigh archiving each. Only find/count/aggregate calls.
 */
export async function collectLakeCleanupReport(now: Date = new Date()): Promise<LakeCleanupRow[]> {
  const testOwners = await User.find(
    { $or: [{ email: { $regex: E2E_EMAIL_PATTERN } }, { username: { $regex: E2E_USERNAME_PATTERN } }] },
    { _id: 1 }
  ).lean();
  const testOwnerIds = testOwners.map(u => String(u._id));

  const lakes = await DataLakeModel.find({
    status: { $nin: ['deleted', 'purging'] },
    $or: [
      {
        status: 'draft',
        pendingConnector: { $exists: true, $ne: null },
        name: GITHUB_LAKE_PLACEHOLDER_NAME,
      },
      { createdByUserId: { $in: testOwnerIds } },
    ],
  }).lean();
  if (lakes.length === 0) return [];

  const lakeIds = lakes.map(l => String(l._id));
  const ownerIds = [...new Set(lakes.map(l => l.createdByUserId).filter(Boolean))];
  const [owners, followRows, grantRows, allTags] = await Promise.all([
    User.find({ _id: { $in: ownerIds } }, { email: 1, username: 1 }).lean(),
    LakeFollow.aggregate<{ _id: string; count: number }>([
      { $match: { dataLakeId: { $in: lakeIds } } },
      { $group: { _id: '$dataLakeId', count: { $sum: 1 } } },
    ]),
    DataLakeAccessGrantModel.aggregate<{ _id: string; count: number }>([
      { $match: { dataLakeId: { $in: lakeIds } } },
      { $group: { _id: '$dataLakeId', count: { $sum: 1 } } },
    ]),
    DataLakeModel.find({ datalakeTag: { $exists: true } }, { datalakeTag: 1 }).lean(),
  ]);
  const ownerById = new Map(owners.map(o => [String(o._id), o]));
  const followersById = new Map(followRows.map(r => [r._id, r.count]));
  const grantsById = new Map(grantRows.map(r => [r._id, r.count]));

  const rows: LakeCleanupRow[] = [];
  for (const lake of lakes) {
    const id = String(lake._id);
    const membership = buildDataLakeMembershipFilter({
      kind: 'owned',
      datalakeTag: lake.datalakeTag,
      fileTagPrefix: lake.fileTagPrefix,
      creatorUserId: lake.createdByUserId,
    });
    const otherTags = allTags.filter(t => String(t._id) !== id && t.datalakeTag).map(t => t.datalakeTag as string);
    const [fileCount, coTaggedFileCount] = await Promise.all([
      FabFile.countDocuments(membership).setOptions({ includeDeleted: true }),
      FabFile.countDocuments({ $and: [membership, { 'tags.name': { $in: otherTags } }] }).setOptions({
        includeDeleted: true,
      }),
    ]);
    const ownerTag = ownerTagOf(ownerById.get(lake.createdByUserId));
    const reasons: LakeCleanupReason[] = [];
    if (lake.status === 'draft' && lake.pendingConnector && lake.name === GITHUB_LAKE_PLACEHOLDER_NAME) {
      reasons.push('placeholder');
    }
    if (ownerTag !== 'other') reasons.push('test-account');
    rows.push({
      id,
      name: lake.name,
      status: lake.status ?? 'unknown',
      reasons,
      ownerTag,
      fileCount,
      ageDays: Math.floor((now.getTime() - new Date(lake.updatedAt).getTime()) / 86_400_000),
      followerCount: followersById.get(id) ?? 0,
      grantCount: grantsById.get(id) ?? 0,
      coTaggedFileCount,
    });
  }
  return rows.sort((a, b) => b.ageDays - a.ageDays);
}

export function formatLakeCleanupReport(rows: readonly LakeCleanupRow[]): string {
  const lines = [
    `${rows.length} lake(s). ageDays counts from the last update. coTagged counts files also tagged into another lake.`,
    'id\tname\tstatus\treasons\townerTag\tfiles\tageDays\tfollowers\tgrants\tcoTagged',
    ...rows.map(r =>
      [
        r.id,
        r.name,
        r.status,
        r.reasons.join('+'),
        r.ownerTag,
        r.fileCount,
        r.ageDays,
        r.followerCount,
        r.grantCount,
        r.coTaggedFileCount,
      ].join('\t')
    ),
  ];
  return lines.join('\n');
}
