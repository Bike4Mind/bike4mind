import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, Types } from 'mongoose';
import { ORG_ARTIFACT_EVERYONE_ROLES, type OrgArtifactEveryoneRole } from '@bike4mind/common';

/** A copy of an artifact that an organization owns. The author's original is never linked for access. */
export interface IOrgArtifact {
  _id: Types.ObjectId;
  organizationId: string;
  title: string;
  type: 'html';
  /** Credit only: grants nothing. Null once that account is erased. */
  createdBy: string | null;
  everyoneRole: OrgArtifactEveryoneRole | null;
  /** Number of the version people see; the base an update is checked against. */
  currentVersion: number;
  deletedAt: Date | null;
  deletedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ModelName = 'OrgArtifact';

const OrgArtifactSchema = new Schema<IOrgArtifact>(
  {
    organizationId: { type: String, required: true },
    title: { type: String, required: true, maxlength: 255 },
    type: { type: String, enum: ['html'], required: true },
    createdBy: { type: String, default: null },
    everyoneRole: { type: String, enum: [...ORG_ARTIFACT_EVERYONE_ROLES, null], default: null },
    currentVersion: { type: Number, required: true, min: 1, default: 1 },
    // No softDeletePlugin: managers list and restore deleted copies, so readers filter explicitly.
    deletedAt: { type: Date, default: null },
    deletedBy: { type: String, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'org_artifacts' }
);

OrgArtifactSchema.index({ organizationId: 1, deletedAt: 1, updatedAt: -1 });
// Account erasure looks these up by person.
OrgArtifactSchema.index({ createdBy: 1 });
OrgArtifactSchema.index({ deletedBy: 1 });
OrgArtifactSchema.index({ deletedAt: 1 }, { partialFilterExpression: { deletedAt: { $type: 'date' } } });

export const OrgArtifactModel: Model<IOrgArtifact> =
  (mongoose.models[ModelName] as Model<IOrgArtifact>) || mongoose.model<IOrgArtifact>(ModelName, OrgArtifactSchema);
