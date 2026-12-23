import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, Types } from 'mongoose';
import { ORG_ARTIFACT_ROLES, isOrgMember, type OrgArtifactRole } from '@bike4mind/common';
import { Organization } from '../infra/admin/OrganizationModel';
import { OrgArtifactModel } from './OrgArtifactModel';

/** One member's own role on one organization artifact. Rows live only as long as the membership. */
export interface IOrgArtifactRole {
  _id: Types.ObjectId;
  organizationId: string;
  orgArtifactId: string;
  userId: string;
  role: OrgArtifactRole;
  createdAt: Date;
  updatedAt: Date;
}

const ModelName = 'OrgArtifactRole';

const OrgArtifactRoleSchema = new Schema<IOrgArtifactRole>(
  {
    organizationId: { type: String, required: true },
    orgArtifactId: { type: String, required: true },
    userId: { type: String, required: true },
    role: { type: String, enum: ORG_ARTIFACT_ROLES, required: true },
  },
  { timestamps: true, versionKey: false, collection: 'org_artifact_roles' }
);

OrgArtifactRoleSchema.index({ orgArtifactId: 1, userId: 1 }, { unique: true });
OrgArtifactRoleSchema.index({ organizationId: 1, userId: 1 });
OrgArtifactRoleSchema.index({ userId: 1 });

export const OrgArtifactRoleModel: Model<IOrgArtifactRole> =
  (mongoose.models[ModelName] as Model<IOrgArtifactRole>) ||
  mongoose.model<IOrgArtifactRole>(ModelName, OrgArtifactRoleSchema);

type SetOrgArtifactRoleInput = Pick<IOrgArtifactRole, 'organizationId' | 'orgArtifactId' | 'userId' | 'role'>;

export const orgArtifactRoleRepository = {
  async findRole(orgArtifactId: string, userId: string): Promise<OrgArtifactRole | null> {
    const row = await OrgArtifactRoleModel.findOne({ orgArtifactId, userId }).select('role').lean();
    return row?.role ?? null;
  },

  /**
   * Write to the organization inside the caller's transaction, and return it, or null once it is deleted.
   *
   * The write is the point. Ending a membership, deleting the organization and every change to one of its
   * artifacts all write here, so two of them running at the same time conflict: one retries and sees the
   * other, instead of committing on access that has just been taken away.
   */
  async holdOrganization(organizationId: string, session: mongoose.mongo.ClientSession) {
    return Organization.findOneAndUpdate(
      { _id: organizationId, deletedAt: null },
      { $set: { updatedAt: new Date() } },
      { session, returnDocument: 'after', runValidators: true }
    ).lean();
  },

  /**
   * Give a current member a role. Returns false, granting nothing, when the person is not a member of the
   * organization or the artifact is not that organization's. Takes the caller's transaction, so a new
   * artifact and its first role can be saved together.
   *
   * Holds the organization, or a grant could commit just after a removal cleared the person's roles, and
   * that role would come back if they ever rejoined.
   */
  async setForMember(
    { organizationId, orgArtifactId, userId, role }: SetOrgArtifactRoleInput,
    session: mongoose.mongo.ClientSession
  ): Promise<boolean> {
    const organization = await orgArtifactRoleRepository.holdOrganization(organizationId, session);
    if (!organization || !isOrgMember({ id: userId }, organization)) return false;

    const artifact = await OrgArtifactModel.exists({ _id: orgArtifactId, organizationId }).session(session);
    if (!artifact) return false;

    // The stored id, not the caller's spelling of it: a differently cased id would make a second row.
    await OrgArtifactRoleModel.updateOne(
      { orgArtifactId: String(artifact._id), userId },
      { $set: { role, organizationId } },
      { upsert: true, session, runValidators: true }
    );
    return true;
  },

  async remove(orgArtifactId: string, userId: string): Promise<void> {
    await OrgArtifactRoleModel.deleteOne({ orgArtifactId, userId });
  },

  /**
   * Drop every role a person holds in an organization. Call it in the transaction that ends the
   * membership: rosters carry no join date, so a row left behind is indistinguishable from a new grant.
   */
  async deleteForDepartedMember(organizationId: string, userId: string): Promise<number> {
    const { deletedCount } = await OrgArtifactRoleModel.deleteMany({ organizationId, userId });
    return deletedCount;
  },

  /** Drop every role and mark every copy deleted, in the transaction that deletes the organization. */
  async endForDeletedOrganization(organizationId: string, deletedBy: string): Promise<void> {
    await OrgArtifactRoleModel.deleteMany({ organizationId });
    await OrgArtifactModel.updateMany(
      { organizationId, deletedAt: null },
      { $set: { deletedAt: new Date(), deletedBy, everyoneRole: null } },
      { runValidators: true }
    );
  },
};
