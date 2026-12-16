import '../../registerMongoosePlugins';
import {
  CALLABLE_FUNCTION_CALL_OPS,
  CALLABLE_FUNCTION_CALL_ROW_OUTCOMES,
  CALLABLE_FUNCTION_CALL_SURFACES,
  type CallableFunctionCallRowOutcome,
  type CallableFunctionCallSummary,
  type ICallableFunctionCall,
  type ICallableFunctionCallDocument,
  type IMongoDocument,
} from '@bike4mind/common';
import mongoose, { Schema, Model, model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import { UserApiKey } from '../auth/UserApiKeyModel';

const SHA256 = /^[0-9a-f]{64}$/;
const CODE = /^[a-z0-9_]{1,40}$/;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,99}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const RuntimeSchema = new Schema(
  {
    kind: { type: String, required: true, maxlength: 40 },
    version: { type: String, required: true, maxlength: 40 },
    lockHash: { type: String, match: SHA256 },
  },
  { _id: false }
);

// Strict, so a field passed in by mistake (an input, an output) is dropped rather than stored.
const CallableFunctionCallSchema = new Schema<ICallableFunctionCallDocument>(
  {
    op: { type: String, enum: CALLABLE_FUNCTION_CALL_OPS, required: true },
    functionId: { type: String, required: true, maxlength: 64 },
    ownerUserId: { type: String },
    callerUserId: { type: String, required: true },
    apiKeyId: { type: String },
    organizationId: { type: String },
    surface: { type: String, enum: CALLABLE_FUNCTION_CALL_SURFACES, required: true },
    pinSeq: { type: Number },
    codeHash: { type: String, match: SHA256 },
    inputHash: { type: String, match: SHA256 },
    dataHashes: { type: [{ type: String, match: SHA256 }], default: [] },
    runtime: { type: RuntimeSchema },
    startedAt: { type: Date, required: true },
    durationMs: { type: Number, required: true, min: 0 },
    initMs: { type: Number, min: 0 },
    inputBytes: { type: Number, min: 0 },
    outputBytes: { type: Number, min: 0 },
    outcome: { type: String, enum: CALLABLE_FUNCTION_CALL_ROW_OUTCOMES, required: true },
    reason: { type: String, match: CODE },
    errorClass: { type: String, match: CLASS_NAME },
  },
  { timestamps: true, strict: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

CallableFunctionCallSchema.index({ functionId: 1, startedAt: -1 }, { name: 'callablefncall_function_started' });
CallableFunctionCallSchema.index({ callerUserId: 1, startedAt: -1 }, { name: 'callablefncall_caller_started' });
// 90 days.
CallableFunctionCallSchema.index({ startedAt: 1 }, { expireAfterSeconds: 7776000, name: 'callablefncall_ttl' });

export interface ICallableFunctionCallModel extends Model<ICallableFunctionCallDocument & IMongoDocument> {}
export const CallableFunctionCall: ICallableFunctionCallModel =
  mongoose.models.CallableFunctionCall ??
  model<ICallableFunctionCallDocument>('CallableFunctionCall', CallableFunctionCallSchema);

class CallableFunctionCallRepository extends BaseRepository<ICallableFunctionCallDocument & IMongoDocument> {
  async record(row: ICallableFunctionCall, callId?: string): Promise<ICallableFunctionCallDocument> {
    const id = callId === undefined ? undefined : new mongoose.Types.ObjectId(callId);
    try {
      return await this.create({ ...row, ...(id ? { _id: id } : {}) });
    } catch (error) {
      if (!id || !(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;
      const keyPattern: unknown = error.keyPattern;
      if (
        keyPattern !== undefined &&
        (!isRecord(keyPattern) || Object.keys(keyPattern).length !== 1 || keyPattern._id !== 1)
      )
        throw error;
      const keyValue: unknown = error.keyValue;
      if (keyValue !== undefined && (!isRecord(keyValue) || String(keyValue._id) !== id.toHexString())) throw error;
      // An insert may commit before its acknowledgement is lost. Reuse that immutable row on retry.
      const existing = await this.findById(id.toHexString());
      if (!existing) throw error;
      return existing;
    }
  }

  /**
   * Overwrites a queued call's row with how it went, so an asynchronous call keeps the one row it was queued as. A
   * row its caller cancelled stays `cancelled`, and is returned as it is.
   */
  async rewrite(id: string, row: Partial<ICallableFunctionCall>): Promise<ICallableFunctionCallDocument> {
    const updated = await this.model.findOneAndUpdate(
      { _id: id, outcome: { $ne: 'cancelled' } },
      { $set: row },
      { returnDocument: 'after', runValidators: true }
    );
    if (updated) return updated;
    const cancelled = await this.model.findOne({ _id: id, outcome: 'cancelled' });
    if (!cancelled) throw new Error('Callable function call row not found');
    return cancelled;
  }

  /**
   * The calls of one owner's function since `since`, by the owner and by recipients of a share, read through
   * `callablefncall_function_started`. A caller the function was never shared with is left out.
   */
  async summarizeForOwner(
    functionId: string,
    ownerUserId: string,
    since: Date,
    recentLimit: number
  ): Promise<CallableFunctionCallSummary> {
    // Contract reads are logged too, but they are not calls of the function.
    const match = {
      functionId,
      ownerUserId,
      op: 'call' as const,
      reason: { $ne: 'not_caller' },
      startedAt: { $gte: since },
    };
    const [counts, recent] = await Promise.all([
      this.model.aggregate<{ _id: CallableFunctionCallRowOutcome; count: number }>([
        { $match: match },
        { $group: { _id: '$outcome', count: { $sum: 1 } } },
      ]),
      this.model
        .find(match, {
          startedAt: 1,
          outcome: 1,
          surface: 1,
          callerUserId: 1,
          pinSeq: 1,
          durationMs: 1,
          apiKeyId: 1,
        })
        .sort({ startedAt: -1 })
        .limit(recentLimit)
        .lean(),
    ]);
    const outcomes: CallableFunctionCallSummary['outcomes'] = {};
    for (const { _id, count } of counts) outcomes[_id] = count;
    // Only the owner's own keys are named; a recipient's key is never looked up.
    const ownKeyIds = [
      ...new Set(recent.flatMap(row => (row.callerUserId === ownerUserId && row.apiKeyId ? [row.apiKeyId] : []))),
    ].filter(id => mongoose.isValidObjectId(id));
    const keyNames = new Map(
      ownKeyIds.length === 0
        ? []
        : (await UserApiKey.find({ _id: { $in: ownKeyIds }, userId: ownerUserId }, { name: 1 }).lean()).map(key => [
            String(key._id),
            key.name,
          ])
    );
    return {
      since,
      total: counts.reduce((sum, { count }) => sum + count, 0),
      outcomes,
      recent: recent.map(row => {
        const byRecipient = row.callerUserId !== ownerUserId;
        return {
          id: String(row._id),
          startedAt: row.startedAt,
          outcome: row.outcome,
          surface: row.surface,
          byRecipient,
          ...(row.pinSeq !== undefined ? { pinSeq: row.pinSeq } : {}),
          durationMs: row.durationMs,
          ...(!byRecipient && row.apiKeyId ? { apiKey: { name: keyNames.get(row.apiKeyId) ?? null } } : {}),
        };
      }),
    };
  }
}

export const callableFunctionCallRepository = new CallableFunctionCallRepository(CallableFunctionCall);

export default CallableFunctionCall;
