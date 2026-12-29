import { OrgArtifactVersionModel } from '@bike4mind/database/models/content/OrgArtifactVersionModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import type { ClientSession, QueryFilter } from 'mongoose';
import type { IOrgArtifactVersion } from '@bike4mind/database/models/content/OrgArtifactVersionModel';

/** Delete the versions that match and give their bytes back to the organization. Returns how many went. */
export async function deleteOrgArtifactVersions(
  organizationId: string,
  filter: { orgArtifactId: string } & Pick<QueryFilter<IOrgArtifactVersion>, 'version'>,
  session: ClientSession
): Promise<number> {
  const rows = await OrgArtifactVersionModel.find({ ...filter, organizationId })
    .select('_id contentSize')
    .session(session)
    .lean();
  if (rows.length === 0) return 0;
  await OrgArtifactVersionModel.deleteMany({ _id: { $in: rows.map(row => row._id) } }).session(session);
  const bytes = rows.reduce((total, row) => total + row.contentSize, 0);
  await organizationRepository.incrementCurrentStorage(organizationId, -bytes, session);
  return rows.length;
}

/** Bytes an organization's artifact copies hold, deleted ones included until they are erased. */
export async function sumOrgArtifactBytes(organizationId: string): Promise<number> {
  const [row] = await OrgArtifactVersionModel.aggregate<{ bytes: number }>([
    { $match: { organizationId } },
    { $group: { _id: null, bytes: { $sum: '$contentSize' } } },
  ]);
  return row?.bytes ?? 0;
}
