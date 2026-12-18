import '../../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  PRODUCT_HOSTING,
  PRODUCT_LIFECYCLES,
  PRODUCT_MONITORING,
  PUBLIC_SLUG_PATTERN,
  STATUS_DOMAIN_FAILURES,
  type StatusProductDoc,
} from '@bike4mind/common/status';

const ModelName = 'StatusProduct';

interface IStatusProductModel extends Model<StatusProductDoc> {}

const SiteSchema = new Schema(
  {
    key: { type: String, required: true },
    publicSlug: { type: String, required: true, match: PUBLIC_SLUG_PATTERN },
    name: { type: String, required: true },
    url: { type: String, required: true },
    order: { type: Number, required: true },
    probeKeys: { type: [String], default: [] },
    retiredAt: { type: Date },
  },
  { _id: false }
);

const StatusDomainCheckSchema = new Schema(
  {
    at: { type: Date, required: true },
    verified: { type: Boolean, required: true },
    reason: { type: String, enum: STATUS_DOMAIN_FAILURES },
    detail: { type: String },
    redirectsHere: { type: Boolean, required: true },
  },
  { _id: false }
);

const StatusDomainSchema = new Schema(
  {
    host: { type: String, required: true },
    addedAt: { type: Date, required: true },
    removedAt: { type: Date },
    lastCheck: { type: StatusDomainCheckSchema },
  },
  { _id: false }
);

const EgressSchema = new Schema(
  {
    checkUrl: { type: String, required: true },
    allowedHosts: { type: [String], default: [] },
    credentialRef: { type: String },
  },
  { _id: false }
);

const StatusProductSchema = new Schema<StatusProductDoc>(
  {
    key: { type: String, required: true },
    publicSlug: { type: String, required: true, match: PUBLIC_SLUG_PATTERN },
    name: { type: String, required: true },
    description: { type: String },
    homepageUrl: { type: String },
    order: { type: Number, required: true },
    lifecycle: { type: String, enum: PRODUCT_LIFECYCLES, required: true, default: 'pending' },
    hosting: { type: String, enum: PRODUCT_HOSTING, required: true },
    monitoring: { type: String, enum: PRODUCT_MONITORING, required: true },
    dependsOn: { type: [String], default: [] },
    sites: { type: [SiteSchema], default: [] },
    statusDomains: { type: [StatusDomainSchema], default: undefined },
    egress: { type: EgressSchema },
    ownerIds: { type: [String], default: [] },
    linkedClientId: { type: String },
    contactEmail: { type: String },
    internalNotes: { type: String },
    publishedAt: { type: Date },
    retiredAt: { type: Date },
    version: { type: Number, default: 1 },
    createdBy: { type: String, required: true },
  },
  { collection: 'statusProducts', timestamps: true }
);

// Unique indexes are built by the status-product-indexes migration.
StatusProductSchema.index({ key: 1 }, { unique: true });
StatusProductSchema.index({ publicSlug: 1 }, { unique: true });
StatusProductSchema.index({ lifecycle: 1, order: 1 });

export const StatusProduct: IStatusProductModel =
  (mongoose.models[ModelName] as IStatusProductModel) ||
  model<StatusProductDoc, IStatusProductModel>(ModelName, StatusProductSchema);
