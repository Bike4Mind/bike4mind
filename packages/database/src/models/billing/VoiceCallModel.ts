import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

export const VOICE_CALL_PROVIDERS = ['openai', 'elevenlabs'] as const;
export type VoiceCallProvider = (typeof VOICE_CALL_PROVIDERS)[number];

/**
 * VoiceCall - one finished voice call, written once when its hold settles (see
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
  /** The span the free daily voice limit counts, where it differs from connectedAt to endedAt. */
  usageStartedAt?: Date | null;
  usageEndedAt?: Date | null;
  /** The provider conversation to read that span from, set until its finished record has been read. */
  openConversationId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type VoiceCallEnded = Pick<
  IVoiceCallDocument,
  'userId' | 'sessionId' | 'provider' | 'connectedAt' | 'endedAt' | 'chargedCredits'
> &
  Partial<Pick<IVoiceCallDocument, 'usageStartedAt' | 'usageEndedAt' | 'openConversationId'>> & { holdStartedAt: Date };

/** A finished call as the free daily voice limit counts it (packages/server-utils/src/voice/voiceDailyLimit.ts). */
export type VoiceCallUsage = {
  callId: string;
  startedAt: Date;
  endedAt: Date;
  /** The row's own endedAt, which recordUsageSpan never moves. */
  settledUntil: Date;
  openConversationId: string | null;
};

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
    usageStartedAt: { type: Date, required: false },
    usageEndedAt: { type: Date, required: false },
    openConversationId: { type: String, required: false },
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

  /** The user's calls on `provider` whose settled end is at or after `since`, oldest first. */
  async findUsageSince(userId: string, provider: VoiceCallProvider, since: Date): Promise<VoiceCallUsage[]> {
    const calls = await this.model
      .find(
        { userId, provider, endedAt: { $gte: since } },
        { callId: 1, connectedAt: 1, endedAt: 1, usageStartedAt: 1, usageEndedAt: 1, openConversationId: 1 }
      )
      .sort({ endedAt: 1 })
      .lean();
    return calls.map(call => ({
      callId: call.callId,
      startedAt: call.usageStartedAt ?? call.connectedAt,
      endedAt: call.usageEndedAt ?? call.endedAt,
      settledUntil: call.endedAt,
      openConversationId: call.openConversationId ?? null,
    }));
  }

  /** Stores the span the daily limit counts for a call, once nothing more can change it. The bill keeps its own times. */
  async recordUsageSpan(callId: string, span: { startedAt: Date; endedAt: Date }): Promise<void> {
    await this.model.updateOne(
      { callId },
      { $set: { usageStartedAt: span.startedAt, usageEndedAt: span.endedAt }, $unset: { openConversationId: '' } },
      { runValidators: true }
    );
  }
}

export const voiceCallRepository = new VoiceCallRepository(VoiceCall);
