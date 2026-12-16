import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import type {
  DataLakeGrantOfferStatus,
  IDataLakeGrantOfferDocument,
  IDataLakeGrantOfferRepository,
} from '@bike4mind/common';
import { DATA_LAKE_GRANT_OFFER_ROLES, DATA_LAKE_GRANT_OFFER_STATUSES } from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { buildPendingOfferExpiryFilter } from './DataLakeOwnershipOfferModel';

const ModelName = 'DataLakeGrantOffer';

const DataLakeGrantOfferSchema = new Schema<IDataLakeGrantOfferDocument>(
  {
    dataLakeId: { type: String, required: true },
    organizationId: { type: String },
    offeredByUserId: { type: String, required: true },
    recipientUserId: { type: String, required: true },
    role: { type: String, enum: [...DATA_LAKE_GRANT_OFFER_ROLES], required: true },
    grantExpiresAt: { type: Date },
    status: { type: String, enum: [...DATA_LAKE_GRANT_OFFER_STATUSES], required: true },
    expiresAt: { type: Date, required: true },
    resolvedAt: { type: Date },
    auditPrincipal: {
      principalKind: { type: String, enum: ['user', 'apiKey', 'system'] },
      principalId: { type: String },
      onBehalfOfUserId: { type: String },
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// One live offer per (lake, recipient); resolved offers accumulate freely.
DataLakeGrantOfferSchema.index(
  { dataLakeId: 1, recipientUserId: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);
DataLakeGrantOfferSchema.index({ recipientUserId: 1, status: 1 });

export const DataLakeGrantOfferModel: mongoose.Model<IDataLakeGrantOfferDocument> =
  (mongoose.models[ModelName] as unknown as mongoose.Model<IDataLakeGrantOfferDocument>) ||
  mongoose.model<IDataLakeGrantOfferDocument>(ModelName, DataLakeGrantOfferSchema);

class DataLakeGrantOfferRepository
  extends BaseRepository<IDataLakeGrantOfferDocument>
  implements IDataLakeGrantOfferRepository
{
  constructor(private offerModel: mongoose.Model<IDataLakeGrantOfferDocument>) {
    super(offerModel);
  }

  async findPendingFor(
    dataLakeId: string,
    recipientUserId: string,
    asOf?: Date
  ): Promise<IDataLakeGrantOfferDocument | null> {
    const doc = await this.offerModel.findOne({
      dataLakeId,
      recipientUserId,
      status: 'pending',
      ...buildPendingOfferExpiryFilter(asOf),
    });
    return (doc?.toJSON() as IDataLakeGrantOfferDocument) ?? null;
  }

  async listPendingForLake(dataLakeId: string, asOf?: Date): Promise<IDataLakeGrantOfferDocument[]> {
    const results = await this.offerModel
      .find({ dataLakeId, status: 'pending', ...buildPendingOfferExpiryFilter(asOf) })
      .sort({ expiresAt: 1 });
    return results.map(r => r.toJSON() as IDataLakeGrantOfferDocument);
  }

  async listPendingForRecipient(recipientUserId: string, asOf?: Date): Promise<IDataLakeGrantOfferDocument[]> {
    const results = await this.offerModel
      .find({ recipientUserId, status: 'pending', ...buildPendingOfferExpiryFilter(asOf) })
      .sort({ expiresAt: 1 });
    return results.map(r => r.toJSON() as IDataLakeGrantOfferDocument);
  }

  async expirePendingFor(dataLakeId: string, recipientUserId: string, asOf: Date): Promise<number> {
    // `$lte` mirrors the live filter's `$gt`, so no row sits pending-and-hidden at the boundary.
    const result = await this.offerModel.updateMany(
      { dataLakeId, recipientUserId, status: 'pending', expiresAt: { $lte: asOf } },
      { $set: { status: 'expired', resolvedAt: asOf } },
      { runValidators: true }
    );
    return result.modifiedCount;
  }

  async resolve(id: string, toStatus: DataLakeGrantOfferStatus): Promise<IDataLakeGrantOfferDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const doc = await this.offerModel.findOneAndUpdate(
      { _id: id, status: 'pending' },
      { $set: { status: toStatus, resolvedAt: new Date() } },
      { returnDocument: 'after', runValidators: true }
    );
    return (doc?.toJSON() as IDataLakeGrantOfferDocument) ?? null;
  }
}

export const dataLakeGrantOfferRepository = new DataLakeGrantOfferRepository(DataLakeGrantOfferModel);
