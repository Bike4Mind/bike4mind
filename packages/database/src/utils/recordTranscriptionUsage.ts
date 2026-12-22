import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import { z } from 'zod';
import {
  AttributedUsageEvent,
  UsageEvent as UsageEventValidator,
  CreditHolderType,
  attributeChargeToFundingSources,
} from '@bike4mind/common';
import { User } from '../models/auth/UserModel';
import { Organization } from '../models/infra/admin/OrganizationModel';
import { UsageEvent } from '../models/billing/UsageEventModel';
import { loadCreditHolderFundingSnapshot } from '../models/billing/creditHolderFundingSnapshot';

const OPERATION_MS = 500;
const CALLER_MS = 1600;
const CLEANUP_RESERVE_MS = 2400;
const fact = z
  .object({
    requestId: z.string(),
    sessionId: z.string(),
    userId: z.string().regex(/^[a-f\d]{24}$/i),
    ownerId: z.string().regex(/^[a-f\d]{24}$/i),
    ownerType: z.enum([CreditHolderType.User, CreditHolderType.Organization]),
    feature: z.literal('transcription'),
    provider: z.string().min(1),
    model: z.string().min(1),
    inputTokens: z.literal(0),
    outputTokens: z.literal(0),
    cachedInputTokens: z.literal(0),
    cacheWriteTokens: z.literal(0),
    units: z.number().finite().nonnegative(),
    costUsd: z.number().finite().nonnegative(),
    creditsCharged: z.number().finite().nonnegative(),
    status: z.literal('ok'),
  })
  .strict();

export type TranscriptionUsageFact = z.input<typeof fact>;
export type TranscriptionUsageResult =
  | { status: 'recorded' }
  | { status: 'skipped'; reason: 'insufficient_time' | 'invalid_usage' | 'database_unavailable' | 'owner_unavailable' }
  | { status: 'unknown'; reason: 'persistence_failed' };

class Stopped extends Error {}

export async function recordTranscriptionUsage(args: {
  event: TranscriptionUsageFact;
  remainingTimeInMillis: () => number | undefined;
}): Promise<TranscriptionUsageResult> {
  const start = performance.now();
  let remaining: number | undefined;
  try {
    remaining = args?.remainingTimeInMillis?.();
  } catch {
    remaining = undefined;
  }
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < CALLER_MS + CLEANUP_RESERVE_MS)
    return { status: 'skipped', reason: 'insufficient_time' };
  const deadline = Math.min(start + CALLER_MS, start + remaining - CLEANUP_RESERVE_MS);
  const parsed = fact.safeParse(args.event);
  if (!parsed.success) return { status: 'skipped', reason: 'invalid_usage' };
  const now = new Date();
  const validated = AttributedUsageEvent.safeParse({ ...parsed.data, createdAt: now, updatedAt: now });
  if (!validated.success) return { status: 'skipped', reason: 'invalid_usage' };
  const connection = User.db;
  if (connection.readyState !== 1 || !connection.db || UsageEvent.db !== connection || Organization.db !== connection)
    return { status: 'skipped', reason: 'database_unavailable' };
  const event = validated.data;
  const id = new mongoose.Types.ObjectId();
  const abort = new AbortController();
  let expired = false;
  const assertActive = () => {
    if (expired || performance.now() >= deadline) throw new Stopped();
  };
  const options = () => {
    assertActive();
    return {
      signal: abort.signal,
      maxTimeMS: Math.max(1, Math.min(OPERATION_MS, Math.floor(deadline - performance.now()))),
    };
  };
  const db = connection.db;
  const work = (async (): Promise<TranscriptionUsageResult> => {
    let session: ReturnType<ReturnType<typeof connection.getClient>['startSession']> | undefined;
    let result: TranscriptionUsageResult = { status: 'unknown', reason: 'persistence_failed' };
    try {
      let fundingBreakdown;
      if (event.creditsCharged > 0) {
        try {
          const snapshot = await loadCreditHolderFundingSnapshot(event.ownerId, event.ownerType, {
            ...options(),
            assertActive,
          });
          assertActive();
          fundingBreakdown = attributeChargeToFundingSources(
            snapshot.lots,
            snapshot.currentCredits,
            event.creditsCharged
          );
        } catch (error) {
          assertActive();
          if (error instanceof Stopped) throw error;
        }
      }
      assertActive();
      const document = new UsageEvent({ ...event, fundingBreakdown, _id: id, __v: 0 });
      const validationError = document.validateSync();
      if (validationError) throw validationError;
      const raw = document.toObject({ virtuals: false });
      const { _id, __v: _version, ...fields } = raw;
      UsageEventValidator.parse({ ...fields, id: String(_id), createdAt: now, updatedAt: now });
      assertActive();
      session = connection.getClient().startSession();
      session.startTransaction({
        maxCommitTimeMS: OPERATION_MS,
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      });
      const fenceUser = async (userId: string) => {
        const active = await db.collection(User.collection.name).updateOne(
          // update-validators-off: Native driver deletion fences do not support Mongoose validators.
          {
            _id: new mongoose.Types.ObjectId(userId),
            deletedAt: null,
            'deletion.purgeStartedAt': null,
            'accountFilePurge.startedAt': null,
          },
          { $inc: { __v: 1 } },
          { ...options(), session }
        );
        assertActive();
        if (active.matchedCount !== 1) throw new Stopped('owner_unavailable');
      };
      await fenceUser(event.userId);
      if (event.ownerType === CreditHolderType.User && event.ownerId !== event.userId) await fenceUser(event.ownerId);
      if (event.ownerType === CreditHolderType.Organization) {
        const owner = await db.collection(Organization.collection.name).updateOne(
          // update-validators-off: Native driver deletion fences do not support Mongoose validators.
          { _id: new mongoose.Types.ObjectId(event.ownerId), deletedAt: null },
          { $inc: { __v: 1 } },
          { ...options(), session }
        );
        assertActive();
        if (owner.matchedCount !== 1) throw new Stopped('owner_unavailable');
      }
      await db.collection(UsageEvent.collection.name).insertOne(raw, { ...options(), session });
      assertActive();
      await session.commitTransaction();
      assertActive();
      result = { status: 'recorded' };
    } catch (error) {
      if (error instanceof Stopped && error.message === 'owner_unavailable')
        result = { status: 'skipped', reason: 'owner_unavailable' };
    } finally {
      if (session) {
        try {
          try {
            if (session.inTransaction()) {
              let abortTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  session.abortTransaction(),
                  new Promise<void>(resolve => {
                    abortTimer = setTimeout(resolve, 100);
                  }),
                ]);
              } finally {
                clearTimeout(abortTimer);
              }
            }
          } finally {
            await session.endSession();
          }
        } catch {
          result = { status: 'unknown', reason: 'persistence_failed' };
        }
      }
    }
    return expired || performance.now() >= deadline ? { status: 'unknown', reason: 'persistence_failed' } : result;
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A dispatched commit can finish after this bound; its acknowledgement must never be retried blindly.
    return await Promise.race([
      work,
      new Promise<TranscriptionUsageResult>(resolve => {
        timer = setTimeout(
          () => {
            expired = true;
            abort.abort();
            resolve({ status: 'unknown', reason: 'persistence_failed' });
          },
          Math.max(0, deadline - performance.now())
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
