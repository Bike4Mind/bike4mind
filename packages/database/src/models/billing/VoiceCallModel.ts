import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

export const VOICE_CALL_PROVIDERS = ['openai', 'elevenlabs'] as const;
export type VoiceCallProvider = (typeof VOICE_CALL_PROVIDERS)[number];

/**
 * VoiceCall - one finished, connected voice call, written once when its hold settles (see
 * packages/server-utils/src/voice/settleVoiceHold.ts and apps/client/server/websocket/voiceSessionEnded.ts).
 * The hold itself lives on the Session and is cleared at settlement, and usage events are per
 * response on the realtime path, so this is the only record of when a call connected and ended.
 * Gear promotions read it to pay for a completed call (apps/client/server/services/gears/promotions.ts).
 */
export interface IVoiceCallDocument extends Document {
  id: string;
  /** The hold's identity, `<sessionId>:<hold start ISO>`; one row per call however many settlers race. */
  callId: string;
  userId: string;
  sessionId: string;
  provider: VoiceCallProvider;
  connectedAt: Date;
  endedAt: Date;
  connectedSeconds: number;
  chargedCredits: number;
  createdAt: Date;
  updatedAt: Date;
}

export type VoiceCallEnded = Pick<
  IVoiceCallDocument,
  'userId' | 'sessionId' | 'provider' | 'connectedAt' | 'endedAt' | 'chargedCredits'
> & { holdStartedAt: Date };

const VoiceCallSchema = new Schema(
  {
    callId: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    sessionId: { type: String, required: true },
    provider: { type: String, enum: VOICE_CALL_PROVIDERS, required: true },
    connectedAt: { type: Date, required: true },
    endedAt: { type: Date, required: true },
    connectedSeconds: { type: Number, required: true, min: 0 },
    chargedCredits: { type: Number, required: true, min: 0 },
  },
  { timestamps: true, collection: 'voice_calls', toJSON: { virtuals: true } }
);

VoiceCallSchema.index({ userId: 1, endedAt: -1 });

export const VoiceCall: Model<IVoiceCallDocument> =
  (mongoose.models.VoiceCall as mongoose.Model<IVoiceCallDocument>) ||
  model<IVoiceCallDocument>('VoiceCall', VoiceCallSchema);

export const voiceCallId = (sessionId: string, holdStartedAt: Date) => `${sessionId}:${holdStartedAt.toISOString()}`;

export class VoiceCallRepository extends BaseRepository<IVoiceCallDocument> {
  constructor(m: Model<IVoiceCallDocument>) {
    super(m);
  }

  /** Records a finished call. Idempotent by call id: a repeated or racing settler leaves the first row. */
  async recordEnded(call: VoiceCallEnded): Promise<void> {
    const { holdStartedAt, ...fields } = call;
    const connectedSeconds = Math.max(0, Math.floor((fields.endedAt.getTime() - fields.connectedAt.getTime()) / 1000));
    await this.model.updateOne(
      { callId: voiceCallId(fields.sessionId, holdStartedAt) },
      { $setOnInsert: { ...fields, connectedSeconds } },
      { upsert: true, runValidators: true }
    );
  }

  /**
   * Whether the user finished a call inside [from, to) that was connected for at least
   * `minSeconds` within that window. Anchored to the call's end: a call still open has no row,
   * a call ending at or after `to` does not count, and time connected before `from` is not counted.
   */
  async hasCompletedCallBetween(userId: string, from: Date, to: Date, minSeconds: number): Promise<boolean> {
    const found = await this.model.exists({
      userId,
      endedAt: { $gte: from, $lt: to },
      chargedCredits: { $gt: 0 },
      $expr: { $gte: [{ $subtract: ['$endedAt', { $max: ['$connectedAt', from] }] }, minSeconds * 1000] },
    });
    return found !== null;
  }

  /**
   * Seconds the user was connected to `provider` since `since`, over finished calls only. A call that
   * started earlier counts from `since`; one that ended by then counts nothing.
   */
  async sumConnectedSecondsSince(userId: string, provider: VoiceCallProvider, since: Date): Promise<number> {
    const [row] = await this.model.aggregate<{ ms: number }>([
      { $match: { userId, provider, endedAt: { $gte: since } } },
      { $group: { _id: null, ms: { $sum: { $subtract: ['$endedAt', { $max: ['$connectedAt', since] }] } } } },
    ]);
    return (row?.ms ?? 0) / 1000;
  }
}

export const voiceCallRepository = new VoiceCallRepository(VoiceCall);
