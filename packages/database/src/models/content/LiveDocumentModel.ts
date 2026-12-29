import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, Types } from 'mongoose';
import { ORG_ARTIFACT_EVERYONE_ROLES, type OrgArtifactEveryoneRole } from '@bike4mind/common';

/** A document an organization owns and its members write together. */
export interface ILiveDocument {
  _id: Types.ObjectId;
  /** Never changes: a document cannot move to another organization. */
  organizationId: string;
  title: string;
  /** Credit only: grants nothing. Null once that account is erased. */
  createdBy: string | null;
  everyoneRole: OrgArtifactEveryoneRole | null;
  deletedAt: Date | null;
  deletedBy: string | null;
  createdAt: Date;
  /** When the title or content last changed. Access changes do not move it. */
  updatedAt: Date;
}

const ModelName = 'LiveDocument';

const LiveDocumentSchema = new Schema<ILiveDocument>(
  {
    organizationId: { type: String, required: true, immutable: true },
    title: { type: String, required: true, maxlength: 255 },
    createdBy: { type: String, default: null },
    everyoneRole: { type: String, enum: [...ORG_ARTIFACT_EVERYONE_ROLES, null], default: null },
    // No softDeletePlugin: managers list and restore deleted documents, so readers filter explicitly.
    deletedAt: { type: Date, default: null },
    deletedBy: { type: String, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'live_documents' }
);

LiveDocumentSchema.index({ organizationId: 1, deletedAt: 1, updatedAt: -1 });
// Account erasure looks these up by person.
LiveDocumentSchema.index({ createdBy: 1 });
LiveDocumentSchema.index({ deletedBy: 1 });
LiveDocumentSchema.index({ deletedAt: 1 }, { partialFilterExpression: { deletedAt: { $type: 'date' } } });

export const LiveDocumentModel: Model<ILiveDocument> =
  (mongoose.models[ModelName] as Model<ILiveDocument>) || mongoose.model<ILiveDocument>(ModelName, LiveDocumentSchema);
