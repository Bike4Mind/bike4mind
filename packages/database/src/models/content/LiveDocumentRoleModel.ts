import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, Types } from 'mongoose';
import { ORG_ARTIFACT_ROLES, isOrgMember, type OrgArtifactRole } from '@bike4mind/common';
import { LiveDocumentModel } from './LiveDocumentModel';
import { holdOrganization } from './organizationHold';

/** One member's own role on one document. Rows live only as long as the membership. */
export interface ILiveDocumentRole {
  _id: Types.ObjectId;
  organizationId: string;
  documentId: string;
  userId: string;
  role: OrgArtifactRole;
  createdAt: Date;
  updatedAt: Date;
}

const ModelName = 'LiveDocumentRole';

const LiveDocumentRoleSchema = new Schema<ILiveDocumentRole>(
  {
    organizationId: { type: String, required: true },
    documentId: { type: String, required: true },
    userId: { type: String, required: true },
    role: { type: String, enum: ORG_ARTIFACT_ROLES, required: true },
  },
  { timestamps: true, versionKey: false, collection: 'live_document_roles' }
);

LiveDocumentRoleSchema.index({ documentId: 1, userId: 1 }, { unique: true });
LiveDocumentRoleSchema.index({ organizationId: 1, userId: 1 });
LiveDocumentRoleSchema.index({ userId: 1 });

export const LiveDocumentRoleModel: Model<ILiveDocumentRole> =
  (mongoose.models[ModelName] as Model<ILiveDocumentRole>) ||
  mongoose.model<ILiveDocumentRole>(ModelName, LiveDocumentRoleSchema);

type SetLiveDocumentRoleInput = Pick<ILiveDocumentRole, 'organizationId' | 'documentId' | 'userId' | 'role'>;

/** Rows end with the membership and the organization through `orgArtifactRoleRepository`. */
export const liveDocumentRoleRepository = {
  async findRole(documentId: string, userId: string): Promise<OrgArtifactRole | null> {
    const row = await LiveDocumentRoleModel.findOne({ documentId, userId }).select('role').lean();
    return row?.role ?? null;
  },

  /**
   * Give a current member a role. Returns false, granting nothing, when the person is not a member of the
   * organization or the document is not that organization's. Holds the organization, so a grant cannot
   * commit just after a removal cleared the person's roles.
   */
  async setForMember(
    { organizationId, documentId, userId, role }: SetLiveDocumentRoleInput,
    session: mongoose.mongo.ClientSession
  ): Promise<boolean> {
    const organization = await holdOrganization(organizationId, session);
    if (!organization || !isOrgMember({ id: userId }, organization)) return false;

    const document = await LiveDocumentModel.exists({ _id: documentId, organizationId }).session(session);
    if (!document) return false;

    // The stored id, not the caller's spelling of it: a differently cased id would make a second row.
    await LiveDocumentRoleModel.updateOne(
      { documentId: String(document._id), userId },
      { $set: { role, organizationId } },
      { upsert: true, session, runValidators: true }
    );
    return true;
  },
};
