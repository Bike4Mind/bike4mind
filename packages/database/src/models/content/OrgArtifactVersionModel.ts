import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, Types } from 'mongoose';

/** One saved version of an organization's artifact copy, holding the cleaned content. */
export interface IOrgArtifactVersion {
  _id: Types.ObjectId;
  orgArtifactId: string;
  organizationId: string;
  version: number;
  content: string;
  contentSize: number;
  /** Null once that account is erased. */
  createdBy: string | null;
  createdAt: Date;
}

const ModelName = 'OrgArtifactVersion';

const OrgArtifactVersionSchema = new Schema<IOrgArtifactVersion>(
  {
    orgArtifactId: { type: String, required: true },
    organizationId: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    content: { type: String, required: true },
    contentSize: { type: Number, required: true, min: 0 },
    createdBy: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: 'org_artifact_versions' }
);

OrgArtifactVersionSchema.index({ orgArtifactId: 1, version: 1 }, { unique: true });
OrgArtifactVersionSchema.index({ organizationId: 1 });
// Account erasure looks this up by person.
OrgArtifactVersionSchema.index({ createdBy: 1 });
OrgArtifactVersionSchema.index({ createdAt: 1 });

export const OrgArtifactVersionModel: Model<IOrgArtifactVersion> =
  (mongoose.models[ModelName] as Model<IOrgArtifactVersion>) ||
  mongoose.model<IOrgArtifactVersion>(ModelName, OrgArtifactVersionSchema);
