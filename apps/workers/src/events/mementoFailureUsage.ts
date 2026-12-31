import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { z } from 'zod';
import {
  AttributedUsageEvent,
  CreditHolderType,
  ModelBackend,
  UsageEventRates,
  UsageEventTurn,
} from '@bike4mind/common';
import { Organization, orgMembershipFilter, UsageEvent, User } from '@bike4mind/database';

const TRANSACTION_MS = 500;
const CLEANUP_MS = 100;
const SAFETY_MS = 400;
// The caller waits for the transaction, an abort after it fails and session cleanup, never longer.
const DEADLINE_MS = 2 * TRANSACTION_MS + CLEANUP_MS;
const REQUIRED_MS = DEADLINE_MS + SAFETY_MS;
const finiteCount = z.number().finite().nonnegative().safe();
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);
const rates = UsageEventRates.refine(value =>
  Object.values(value).every(rate => rate === undefined || (Number.isFinite(rate) && rate >= 0))
);
const turn = UsageEventTurn.refine(value =>
  Object.values(value).every(count => count === undefined || (Number.isFinite(count) && count >= 0))
);

const failureUsage = z
  .object({
    provider: identifier.refine(value => Object.values(ModelBackend).includes(value as ModelBackend)),
    model: identifier,
    costUsd: z.number().finite().nonnegative(),
    status: z.enum(['error', 'timeout', 'refusal']),
    creditsCharged: z.literal(0).optional(),
    providerInputTokens: finiteCount.optional(),
    providerOutputTokens: finiteCount.optional(),
    cachedInputTokens: finiteCount.optional(),
    cacheWriteTokens: finiteCount.optional(),
    cacheWrite1hTokens: finiteCount.optional(),
    rates: rates.optional(),
    priceSource: z.enum(['catalog', 'literal']).optional(),
    priceRowId: z
      .string()
      .regex(/^[a-f\d]{24}$/i)
      .optional(),
    turnUsage: z.array(turn).max(100).optional(),
    turnUsageTruncated: z.boolean().optional(),
    latencyMs: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .refine(value =>
    [value.providerInputTokens, value.providerOutputTokens, value.cachedInputTokens, value.cacheWriteTokens].some(
      count => count !== undefined && count > 0
    )
  )
  .refine(value => (value.cacheWrite1hTokens ?? 0) <= (value.cacheWriteTokens ?? 0));

export type MementoFailureUsage = z.input<typeof failureUsage>;
export type MementoFailureUsageArgs = {
  userId: string;
  usage: MementoFailureUsage;
  remainingTimeInMillis: () => number;
  occurredAt?: Date;
};
export type MementoFailureUsageResult =
  | { status: 'recorded' }
  | {
      status: 'skipped';
      reason: 'invalid_usage' | 'invalid_owner' | 'insufficient_time' | 'database_unavailable' | 'owner_unavailable';
    }
  | { status: 'unknown'; reason: 'persistence_failed' };

class RecorderStopped extends Error {
  constructor(readonly reason: 'insufficient_time' | 'owner_unavailable') {
    super(reason);
  }
}

class RecorderWriteFailed extends Error {}

function remainingTime(read: () => number): number {
  try {
    const value = read();
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

export async function recordMementoFailureUsage(args: MementoFailureUsageArgs): Promise<MementoFailureUsageResult> {
  if (typeof args?.remainingTimeInMillis !== 'function' || remainingTime(args.remainingTimeInMillis) < REQUIRED_MS)
    return { status: 'skipped', reason: 'insufficient_time' };
  const parsed = failureUsage.safeParse(args.usage);
  if (
    !parsed.success ||
    (args.occurredAt !== undefined &&
      (!(args.occurredAt instanceof Date) || !Number.isFinite(args.occurredAt.getTime())))
  )
    return { status: 'skipped', reason: 'invalid_usage' };
  if (typeof args.userId !== 'string' || !/^[a-f\d]{24}$/i.test(args.userId))
    return { status: 'skipped', reason: 'invalid_owner' };

  const connection = User.db;
  if (connection.readyState !== 1 || !connection.db || UsageEvent.db !== connection || Organization.db !== connection)
    return { status: 'skipped', reason: 'database_unavailable' };

  const userId = new mongoose.Types.ObjectId(args.userId);
  const usage = structuredClone(parsed.data);
  const occurredAt = args.occurredAt ? new Date(args.occurredAt) : new Date();
  const eventId = new mongoose.Types.ObjectId();
  const requestId = randomUUID();
  const users = connection.db.collection(User.collection.name);
  const organizations = connection.db.collection(Organization.collection.name);
  const events = connection.db.collection(UsageEvent.collection.name);
  let expired = false;
  const assertHeadroom = () => {
    if (expired || remainingTime(args.remainingTimeInMillis) < TRANSACTION_MS + CLEANUP_MS + SAFETY_MS)
      throw new RecorderStopped('insufficient_time');
  };
  if (remainingTime(args.remainingTimeInMillis) < REQUIRED_MS)
    return { status: 'skipped', reason: 'insufficient_time' };

  let session: ReturnType<ReturnType<typeof connection.getClient>['startSession']>;
  try {
    session = connection.getClient().startSession();
  } catch {
    return { status: 'skipped', reason: 'database_unavailable' };
  }
  const recording = (async (): Promise<MementoFailureUsageResult> => {
    let result: MementoFailureUsageResult = { status: 'unknown', reason: 'persistence_failed' };
    try {
      await session.withTransaction(
        async () => {
          try {
            assertHeadroom();
            const owner = await users.findOneAndUpdate(
              // update-validators-off: Native driver guards do not accept Mongoose validators.
              {
                _id: userId,
                deletedAt: null,
                'deletion.purgeStartedAt': null,
                'accountFilePurge.startedAt': null,
              },
              { $inc: { __v: 1 } },
              { projection: { _id: 1, organizationId: 1 }, returnDocument: 'after', session, maxTimeMS: TRANSACTION_MS }
            );
            if (!owner) throw new RecorderStopped('owner_unavailable');
            let ownerId = userId.toHexString();
            let ownerType = CreditHolderType.User;
            if (owner.organizationId !== undefined && owner.organizationId !== null) {
              const organizationId = String(owner.organizationId);
              if (!/^[a-f\d]{24}$/i.test(organizationId)) throw new RecorderStopped('owner_unavailable');
              assertHeadroom();
              const activeOrganization = await organizations.updateOne(
                // update-validators-off: Native driver guards do not accept Mongoose validators.
                {
                  _id: new mongoose.Types.ObjectId(organizationId),
                  deletedAt: null,
                  ...orgMembershipFilter(args.userId),
                },
                { $inc: { __v: 1 } },
                { session, maxTimeMS: TRANSACTION_MS }
              );
              if (activeOrganization.matchedCount === 1) {
                ownerId = organizationId;
                ownerType = CreditHolderType.Organization;
              } else {
                // A live organization the user is not in never pays, so the usage is their own.
                const liveOrganization = await organizations.findOne(
                  { _id: new mongoose.Types.ObjectId(organizationId), deletedAt: null },
                  { projection: { _id: 1 }, session, maxTimeMS: TRANSACTION_MS }
                );
                if (!liveOrganization) throw new RecorderStopped('owner_unavailable');
              }
            }
            const event = AttributedUsageEvent.parse({
              ...usage,
              requestId,
              userId: userId.toHexString(),
              ownerId,
              ownerType,
              feature: 'operations',
              source: 'system',
              settledBasis: 'provider',
              creditsCharged: 0,
              requestMeta: { operation: 'memento' },
              createdAt: occurredAt,
              updatedAt: occurredAt,
            });
            const document = new UsageEvent({ ...event, _id: eventId, __v: 0 });
            const validationError = document.validateSync();
            if (validationError) throw validationError;
            assertHeadroom();
            await events.insertOne(document.toObject({ virtuals: false }), { session, maxTimeMS: TRANSACTION_MS });
            assertHeadroom();
            // Manual commit keeps withTransaction from replaying the insert after an ambiguous acknowledgement.
            await session.commitTransaction();
          } catch (error) {
            if (error instanceof RecorderStopped) throw error;
            throw new RecorderWriteFailed();
          }
        },
        {
          maxCommitTimeMS: TRANSACTION_MS,
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
        }
      );
      result = { status: 'recorded' };
    } catch (error) {
      if (error instanceof RecorderStopped) result = { status: 'skipped', reason: error.reason };
    } finally {
      try {
        await session.endSession();
      } catch {
        result = { status: 'unknown', reason: 'persistence_failed' };
      }
    }
    return result;
  })();
  // Past the deadline the recording runs on to its own server limits, abort and cleanup, but starts no new write.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      recording,
      new Promise<MementoFailureUsageResult>(resolve => {
        timer = setTimeout(() => {
          expired = true;
          resolve({ status: 'unknown', reason: 'persistence_failed' });
        }, DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
