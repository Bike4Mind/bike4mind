import '../../../registerMongoosePlugins';
import { ICacheDocument, ICacheRepository } from '@bike4mind/common';
import mongoose from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

function extractCount(result: unknown, key: string): number {
  if (!result || typeof result !== 'object') {
    throw new Error(`Invalid counter result from MongoDB for key: ${key}`);
  }
  const count = (result as { count?: unknown }).count;
  if (typeof count !== 'number') {
    throw new Error(`Counter value is not a number for key: ${key}`);
  }
  return count;
}

class CacheRepository extends BaseRepository<ICacheDocument> implements ICacheRepository {
  constructor(model: mongoose.Model<ICacheDocument>) {
    super(model);
  }

  /**
   * Returns the entry only while it is still live. The `expiresAt` TTL index is what eventually
   * deletes the row, but Mongo's TTL monitor runs about once a minute, so without this guard an
   * entry stayed readable for up to ~60s past its own expiry - a stale report served as fresh, a
   * closed rate-limit window read as open. Callers that need the expired document itself (to
   * report a window's reset time, say) must query the model directly.
   *
   * A row with no `expiresAt` at all never expires - the TTL index ignores it too - so it stays
   * readable.
   */
  async findByKey(key: string) {
    return this.findOne({ key, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });
  }

  async deleteByKey(key: string) {
    await this.model.deleteOne({ key });
  }

  /**
   * Atomically delete a counter and return the document as it stood at the
   * moment of deletion - a single `findOneAndDelete`, so there is no window
   * between reading a counter's value and clearing it for a caller (like a
   * rate-limit reset) that needs to report the value it actually removed.
   * Unlike `findByKey`, this has no `expiresAt` predicate, so it also matches
   * (and deletes) an expired-but-not-yet-TTL-swept row. Returns null only
   * when no document at all exists for the key.
   */
  async deleteByKeyAndReturn(key: string) {
    return this.model.findOneAndDelete({ key });
  }

  async createOrUpdate(data: Omit<ICacheDocument, 'id' | 'updatedAt' | 'createdAt'>): Promise<ICacheDocument> {
    return this.model.findOneAndUpdate({ key: data.key }, data, { upsert: true, returnDocument: 'after' });
  }

  /**
   * Atomically increment a counter stored in cache using MongoDB $inc
   * This is safe under concurrent load - no race conditions
   *
   * @param key - Cache key for the counter
   * @param ttlMs - TTL in milliseconds
   * @returns Current count after increment
   */
  async incrementCounter(key: string, ttlMs: number): Promise<number> {
    const expiresAt = new Date(Date.now() + ttlMs);

    const result = await this.model.findOneAndUpdate(
      { key },
      {
        $inc: { 'result.count': 1 },
        $setOnInsert: { key, expiresAt },
        // Update expiry on each request to maintain sliding window
        $set: { expiresAt },
      },
      {
        upsert: true,
        returnDocument: 'after', // Return updated document
      }
    );

    // Validate the result has the expected structure
    if (!result?.result || typeof result.result !== 'object') {
      throw new Error(`Invalid counter result from MongoDB for key: ${key}`);
    }

    const count = (result.result as { count?: number }).count;
    if (typeof count !== 'number') {
      throw new Error(`Counter value is not a number for key: ${key}`);
    }

    return count;
  }

  /**
   * Atomically increment a counter ONLY if it's under the specified limit
   * This prevents race conditions in rate limiting - check and increment happen atomically
   *
   * @param key - Cache key for the counter
   * @param limit - Maximum allowed count (inclusive)
   * @param ttlMs - TTL in milliseconds
   * @returns Object with success status and current count
   */
  async incrementCounterConditional(
    key: string,
    limit: number,
    ttlMs: number
  ): Promise<{ success: boolean; count: number }> {
    if (limit < 1) {
      return { success: false, count: 0 };
    }

    const expiresAt = new Date(Date.now() + ttlMs);

    // Fast path: increment if under limit (handles existing documents)
    const result = await this.model.findOneAndUpdate(
      {
        key,
        'result.count': { $lt: limit },
      },
      {
        $inc: { 'result.count': 1 },
        $set: { expiresAt }, // Sliding window - extend on each successful increment
      },
      { returnDocument: 'after' }
    );

    if (result) {
      return { success: true, count: extractCount(result.result, key) };
    }

    // Cold path: no doc matched - either it doesn't exist, or count >= limit.
    // Ensure the document exists atomically (no E11000 because $setOnInsert
    // is a no-op when the doc already exists), then re-run the conditional $inc.
    // Seed count=0 so the retry's $inc lands at 1 if we're the creator.
    await this.model.updateOne({ key }, { $setOnInsert: { key, result: { count: 0 }, expiresAt } }, { upsert: true });

    const retried = await this.model.findOneAndUpdate(
      {
        key,
        'result.count': { $lt: limit },
      },
      {
        $inc: { 'result.count': 1 },
        $set: { expiresAt },
      },
      { returnDocument: 'after' }
    );

    if (retried) {
      return { success: true, count: extractCount(retried.result, key) };
    }

    // Retry didn't match - doc exists and count >= limit.
    const existing = await this.model.findOne({ key });
    const currentCount = (existing?.result as { count?: number })?.count ?? 0;
    return { success: false, count: currentCount };
  }

  /**
   * Atomically increment a counter only if it's under the specified limit,
   * using FIXED-WINDOW semantics. Unlike `incrementCounterConditional`, this
   * method preserves the original `expiresAt` across increments - the window
   * opens on the first request and closes deterministically `ttlMs` later.
   *
   * Algorithm:
   *   1. Try to atomically `$inc` if the doc exists, is not expired, and is
   *      under the limit. No `expiresAt` modification -> fixed window.
   *   2. If (1) didn't match, try to upsert a fresh window - matches docs
   *      that are absent, expired, or have a legacy non-object `result` shape
   *      (this handles in-flight cache rows from before this migration).
   *   3. If the upsert hits a duplicate-key error, the doc exists and is
   *      not expired, so it's either at the limit OR another caller just
   *      seeded a fresh window. Retry (1) once to disambiguate. If still
   *      no match, fall through to a lookup and report "at limit".
   *
   * @param key - Cache key for the counter
   * @param limit - Maximum allowed count (inclusive)
   * @param ttlMs - Window duration in milliseconds
   * @returns success/count/expiresAt - expiresAt lets callers compute Retry-After
   */
  async tryIncrementWithinLimitFixedWindow(
    key: string,
    limit: number,
    ttlMs: number
  ): Promise<{ success: boolean; count: number; expiresAt: Date }> {
    return this.tryAddWithinLimitFixedWindow(key, 1, limit, ttlMs);
  }

  /**
   * `tryIncrementWithinLimitFixedWindow` generalized to add `amount` per call (spend
   * metering, where each event's weight differs). All-or-nothing: if count + amount
   * would exceed `limit`, nothing is applied. `amount <= 0` is a no-op success (nothing
   * to meter); a window that cannot fit `amount` at all (`limit < amount`) is a deny.
   */
  async tryAddWithinLimitFixedWindow(
    key: string,
    amount: number,
    limit: number,
    ttlMs: number,
    opts?: { outsideTransaction?: boolean }
  ): Promise<{ success: boolean; count: number; expiresAt: Date }> {
    // An explicit null session opts out of the ambient transaction: a refused claim's duplicate-key
    // error would otherwise abort the caller's transaction.
    const txn = opts?.outsideTransaction ? { session: null } : {};
    const now = new Date();
    const freshExpiresAt = new Date(now.getTime() + ttlMs);

    const readSuccess = (doc: ICacheDocument): { success: true; count: number; expiresAt: Date } => {
      const count = (doc.result as { count?: number })?.count;
      if (typeof count !== 'number') {
        throw new Error(`Counter value is not a number for key: ${key}`);
      }
      return { success: true, count, expiresAt: doc.expiresAt };
    };

    if (amount <= 0) {
      // Nothing to meter. Report current window state without consuming from it.
      const existing = await this.model.findOne({ key, expiresAt: { $gt: now } }, null, txn);
      const count = (existing?.result as { count?: number })?.count ?? 0;
      return { success: true, count, expiresAt: existing?.expiresAt ?? freshExpiresAt };
    }

    // `count + amount <= limit`, expressed as a query bound. With amount = 1 this is the
    // original `$lt: limit`. Also the `limit < amount` deny: the bound goes negative and
    // matches nothing (counts are never negative).
    const roomBound = { $lte: limit - amount };

    // (1) Add if doc exists, in-window, and the amount still fits.
    const incremented = await this.model.findOneAndUpdate(
      {
        key,
        expiresAt: { $gt: now },
        'result.count': roomBound,
      },
      { $inc: { 'result.count': amount } },
      { returnDocument: 'after', ...txn }
    );
    if (incremented) return readSuccess(incremented);

    // (2) Claim a fresh window - absent doc, expired doc, or legacy shape. Skipped when the
    // amount cannot fit even in an empty window, which must deny rather than seed count > limit.
    if (amount <= limit) {
      try {
        const claimed = await this.model.findOneAndUpdate(
          {
            key,
            $or: [{ expiresAt: { $lte: now } }, { 'result.count': { $exists: false } }],
          },
          { $set: { result: { count: amount }, expiresAt: freshExpiresAt } },
          { upsert: true, returnDocument: 'after', ...txn }
        );
        if (claimed) return readSuccess(claimed);
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
        // (3) Duplicate-key: doc exists, not expired. Either at limit or another
        // caller just claimed it. Retry the add once.
        const retried = await this.model.findOneAndUpdate(
          {
            key,
            expiresAt: { $gt: now },
            'result.count': roomBound,
          },
          { $inc: { 'result.count': amount } },
          { returnDocument: 'after', ...txn }
        );
        if (retried) return readSuccess(retried);
      }
    }

    // No room. Look up current state for Retry-After.
    const existing = await this.model.findOne({ key }, null, txn);
    const count = (existing?.result as { count?: number })?.count ?? limit;
    return {
      success: false,
      count,
      expiresAt: existing?.expiresAt ?? freshExpiresAt,
    };
  }

  /**
   * Inverse of `tryAddWithinLimitFixedWindow`: live window only, clamped at 0, no-op otherwise.
   * Passing the grant's `expiresAt` pins the release to that window, so one that has since rolled
   * over is left alone.
   */
  async releaseFromFixedWindow(
    key: string,
    amount: number,
    expiresAt?: Date,
    opts?: { outsideTransaction?: boolean }
  ): Promise<void> {
    if (!(amount > 0)) return;
    const now = new Date();
    await this.model.updateOne(
      {
        key,
        expiresAt: expiresAt ? { $eq: expiresAt, $gt: now } : { $gt: now },
        'result.count': { $type: 'number' },
      },
      [{ $set: { 'result.count': { $max: [0, { $subtract: ['$result.count', amount] }] } } }],
      {
        updatePipeline: true,
        // mongoose types `session` as non-null, but an explicit null is what opts out of the ambient one
        ...((opts?.outsideTransaction ? { session: null } : {}) as { session?: undefined }),
      }
    );
  }

  /**
   * Atomically decrement a counter (used for rollback)
   *
   * @param key - Cache key for the counter
   * @returns Current count after decrement
   */
  async decrementCounter(key: string): Promise<number> {
    const result = await this.model.findOneAndUpdate(
      { key },
      { $inc: { 'result.count': -1 } },
      { returnDocument: 'after' }
    );

    if (!result?.result || typeof result.result !== 'object') {
      return 0;
    }

    const count = (result.result as { count?: number }).count;
    return typeof count === 'number' ? count : 0;
  }

  /**
   * Atomically claim a deduplication key.
   * Uses atomic operations to prevent race conditions where multiple workers
   * could both claim the same key.
   *
   * @param key - Cache key to claim
   * @param data - Data to store if key is newly claimed
   * @param ttlMs - TTL in milliseconds
   * @returns Object with claimed flag (true if we created it, false if it existed)
   */
  async claimDedup(
    key: string,
    data: Record<string, unknown>,
    ttlMs: number
  ): Promise<{ claimed: boolean; existingData?: Record<string, unknown> }> {
    // Use a single timestamp for all operations to prevent race conditions
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    // Phase 1: Try to claim an expired document atomically
    // This handles the case where a document exists but has expired
    const claimedExpired = await this.model.findOneAndUpdate(
      { key, expiresAt: { $lt: now } },
      { $set: { result: data, expiresAt } },
      { returnDocument: 'after' }
    );

    if (claimedExpired) {
      return { claimed: true };
    }

    // Phase 2: Try to insert a new document
    // Use $setOnInsert with upsert - only sets fields if document is newly created
    const existingDoc = await this.model.findOneAndUpdate(
      { key },
      {
        $setOnInsert: {
          key,
          result: data,
          expiresAt,
        },
      },
      {
        upsert: true,
        returnDocument: 'before', // Return the document BEFORE update (null if newly created)
      }
    );

    // If existingDoc is null, we just created the document - we claimed it
    if (!existingDoc) {
      return { claimed: true };
    }

    // Document exists and is not expired (we checked in Phase 1) - someone else owns it
    return {
      claimed: false,
      existingData: existingDoc.result as Record<string, unknown> | undefined,
    };
  }

  /**
   * Read a dedupe entry's value without claiming or mutating it.
   *
   * Treats an expired-but-not-yet-swept document as absent: Mongo's TTL monitor
   * runs about once a minute, so `expiresAt <= now` rows are still readable and
   * would otherwise look like live reservations.
   */
  async readDedup(key: string): Promise<Record<string, unknown> | null> {
    const doc = await this.model.findOne({ key, expiresAt: { $gt: new Date() } });
    return (doc?.result as Record<string, unknown> | undefined) ?? null;
  }

  /**
   * Compare-and-set on a dedupe entry: replace `result` only while
   * `result[ownerField]` still equals `ownerValue`.
   *
   * The owner guard is what stops a submit that stalled past its TTL from
   * overwriting a newer submit's reservation. Passing `ttlMs` extends the
   * expiry; omitting it leaves the original expiry in place, which is what a
   * state flip wants - the window should not slide just because the state moved.
   */
  async casUpdateDedup(
    key: string,
    ownerField: string,
    ownerValue: string,
    data: Record<string, unknown>,
    ttlMs?: number
  ): Promise<boolean> {
    const set: Record<string, unknown> = { result: data };
    if (ttlMs !== undefined) {
      set.expiresAt = new Date(Date.now() + ttlMs);
    }

    const updated = await this.model.findOneAndUpdate(
      { key, [`result.${ownerField}`]: ownerValue },
      { $set: set },
      { returnDocument: 'after' }
    );

    return !!updated;
  }

  /**
   * Compare-and-delete on a dedupe entry: remove it only while
   * `result[ownerField]` still equals `ownerValue`.
   */
  async casDeleteDedup(key: string, ownerField: string, ownerValue: string): Promise<boolean> {
    const result = await this.model.deleteOne({ key, [`result.${ownerField}`]: ownerValue });
    return (result.deletedCount ?? 0) > 0;
  }

  /**
   * Leases live in `result.holders` as `{ id, expiresAt }`. One pipeline update prunes lapsed leases,
   * admits the holder only while fewer than `limit` remain, and stretches the row's own `expiresAt` to
   * the latest lease so the TTL index drops an idle semaphore. Atomic per key, so concurrent callers
   * on different instances cannot overshoot the limit.
   */
  async tryAcquireLease(key: string, holderId: string, limit: number, leaseMs: number): Promise<boolean> {
    const now = new Date();
    const lease = { id: holderId, expiresAt: new Date(now.getTime() + leaseMs) };
    const pipeline = [
      {
        $set: {
          _live: {
            $filter: { input: { $ifNull: ['$result.holders', []] }, cond: { $gt: ['$$this.expiresAt', now] } },
          },
        },
      },
      {
        $set: {
          result: {
            holders: {
              $cond: [{ $lt: [{ $size: '$_live' }, limit] }, { $concatArrays: ['$_live', [lease]] }, '$_live'],
            },
          },
        },
      },
      { $set: { expiresAt: { $ifNull: [{ $max: '$result.holders.expiresAt' }, now] } } },
      { $unset: '_live' },
    ];
    const attempt = async () => {
      const doc = await this.model.collection.findOneAndUpdate({ key }, pipeline, {
        upsert: true,
        returnDocument: 'after',
        projection: { 'result.holders.id': 1 },
      });
      const holders = (doc?.result as { holders?: { id: string }[] } | undefined)?.holders ?? [];
      return holders.some(holder => holder.id === holderId);
    };
    try {
      return await attempt();
    } catch (err) {
      // Two first-ever acquires raced on the upsert; the loser's retry now finds the row.
      if ((err as { code?: number }).code !== 11000) throw err;
      return attempt();
    }
  }

  /** Extends a live holder in place; a released or lapsed holder must never be resurrected. */
  async renewLease(key: string, holderId: string, leaseMs: number): Promise<boolean> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseMs);
    const result = await this.model.collection.updateOne(
      { key, 'result.holders': { $elemMatch: { id: holderId, expiresAt: { $gt: now } } } },
      [
        {
          $set: {
            'result.holders': {
              $map: {
                input: '$result.holders',
                as: 'holder',
                in: {
                  $cond: [
                    { $eq: ['$$holder.id', holderId] },
                    { $mergeObjects: ['$$holder', { expiresAt: { $max: ['$$holder.expiresAt', expiresAt] } }] },
                    '$$holder',
                  ],
                },
              },
            },
          },
        },
        { $set: { expiresAt: { $max: '$result.holders.expiresAt' } } },
      ]
    );
    return result.matchedCount > 0;
  }

  async releaseLease(key: string, holderId: string): Promise<void> {
    await this.model.updateOne({ key }, { $pull: { 'result.holders': { id: holderId } } });
  }

  /**
   * Reserves the next evenly spaced slot on a shared pacing key (GCRA): slots are at least
   * `intervalMs` apart across every caller, so any rolling window holds at most its share. A slot
   * further than `maxWaitMs` out is refused without being taken. Times come from the server's
   * $$NOW, so callers on different hosts agree; `waitMs` is how long the caller should sleep.
   */
  async reserveRateSlot(
    key: string,
    intervalMs: number,
    maxWaitMs: number
  ): Promise<{ granted: boolean; slotAt: Date; waitMs: number }> {
    const pipeline = [
      {
        $set: {
          result: {
            $let: {
              vars: { next: { $max: ['$$NOW', { $ifNull: ['$result.next', '$$NOW'] }] } },
              in: {
                $cond: [
                  { $lte: [{ $subtract: ['$$next', '$$NOW'] }, maxWaitMs] },
                  { next: { $add: ['$$next', intervalMs] }, slotAt: '$$next', granted: true, at: '$$NOW' },
                  { next: '$$next', slotAt: '$$next', granted: false, at: '$$NOW' },
                ],
              },
            },
          },
        },
      },
      { $set: { expiresAt: { $add: ['$result.next', 60_000] } } },
    ];
    const attempt = () => {
      // update-validators-off: native-driver aggregation pipeline update, which Mongoose cannot validate
      return this.model.collection.findOneAndUpdate({ key }, pipeline, { upsert: true, returnDocument: 'after' });
    };
    let doc;
    try {
      doc = await attempt();
    } catch (err) {
      // Two first-ever reservations raced on the upsert; the loser's retry now finds the row.
      if ((err as { code?: number }).code !== 11000) throw err;
      doc = await attempt();
    }
    const result = doc?.result as { granted?: boolean; slotAt?: Date; at?: Date } | undefined;
    if (!result?.slotAt || !result.at) throw new Error(`Invalid rate slot result from MongoDB for key: ${key}`);
    return {
      granted: result.granted === true,
      slotAt: result.slotAt,
      waitMs: Math.max(0, result.slotAt.getTime() - result.at.getTime()),
    };
  }

  /** Runs a single-document pipeline update on the native driver, retrying the first-ever upsert race. */
  private async runCounterPipeline(key: string, pipeline: Record<string, unknown>[]): Promise<Record<string, unknown>> {
    const attempt = () => {
      // update-validators-off: native-driver aggregation pipeline update, which Mongoose cannot validate
      return this.model.collection.findOneAndUpdate({ key }, pipeline, { upsert: true, returnDocument: 'after' });
    };
    let doc;
    try {
      doc = await attempt();
    } catch (err) {
      // Two first-ever writers raced on the upsert; the loser's retry now finds the row.
      if ((err as { code?: number }).code !== 11000) throw err;
      doc = await attempt();
    }
    const result: unknown = doc?.result;
    if (!result || typeof result !== 'object') {
      throw new Error(`Invalid counter result from MongoDB for key: ${key}`);
    }
    return result as Record<string, unknown>;
  }

  /**
   * Takes one call from a budget shared by every process: at most `limit` calls in any rolling
   * `windowMs`, and at most `laneLimit` of them from `lane`. Check and take are one atomic update on
   * the server's $$NOW, so neither a window edge nor a host clock can let extra calls through.
   * Refused while `pauseCallBudget` holds the key. `retryAt` is the earliest time a call could fit.
   */
  async takeFromCallBudget(
    key: string,
    params: { lane: string; limit: number; laneLimit: number; windowMs: number },
    /** Replaces the server clock, for tests that simulate hours. */
    clock?: Date
  ): Promise<{ granted: boolean; paused: boolean; retryAt: Date }> {
    const { lane, limit, laneLimit, windowMs } = params;
    const now = clock ?? '$$NOW';
    const inLane = { $filter: { input: '$_calls', cond: { $eq: ['$$this.lane', { $literal: lane }] } } };
    const result = await this.runCounterPipeline(key, [
      {
        $set: {
          _calls: {
            $map: {
              input: {
                $filter: {
                  input: { $ifNull: ['$result.calls', []] },
                  cond: { $gt: ['$$this.at', { $subtract: [now, windowMs] }] },
                },
              },
              // A clock that stepped back must not hold a call for longer than one window.
              in: { lane: '$$this.lane', at: { $min: ['$$this.at', now] } },
            },
          },
        },
      },
      {
        $set: {
          _paused: { $gt: [{ $ifNull: ['$result.pausedUntil', new Date(0)] }, now] },
          _fits: { $and: [{ $lt: [{ $size: '$_calls' }, limit] }, { $lt: [{ $size: inLane }, laneLimit] }] },
        },
      },
      { $set: { _granted: { $and: [{ $not: ['$_paused'] }, '$_fits'] } } },
      {
        $set: {
          result: {
            $mergeObjects: [
              '$result',
              {
                calls: {
                  $cond: [
                    '$_granted',
                    { $concatArrays: ['$_calls', [{ lane: { $literal: lane }, at: now }]] },
                    '$_calls',
                  ],
                },
                granted: '$_granted',
                paused: '$_paused',
                at: now,
              },
            ],
          },
          expiresAt: { $max: ['$expiresAt', { $add: [now, 2 * windowMs] }] },
        },
      },
      { $unset: ['_calls', '_paused', '_fits', '_granted'] },
    ]);

    const { granted, paused, at, pausedUntil } = result as {
      granted?: boolean;
      paused?: boolean;
      at?: Date;
      pausedUntil?: Date;
    };
    if (typeof granted !== 'boolean' || !at) throw new Error(`Invalid call budget result from MongoDB for key: ${key}`);
    const calls = result.calls as { lane: string; at: Date }[];
    const opensAt = (times: number[], max: number) =>
      times.length < max || max < 1 ? 0 : times.sort((a, b) => a - b)[times.length - max] + windowMs;
    const retryAt = Math.max(
      at.getTime(),
      paused && pausedUntil ? pausedUntil.getTime() : 0,
      opensAt(
        calls.map(call => call.at.getTime()),
        limit
      ),
      opensAt(
        calls.filter(call => call.lane === lane).map(call => call.at.getTime()),
        laneLimit
      )
    );
    return { granted, paused: paused === true, retryAt: new Date(retryAt) };
  }

  /**
   * Pauses a `takeFromCallBudget` key for everyone. A pause never ends earlier than one already set.
   * Each new limit within `memoryMs` of the last pause adds a doubling extra wait, up to
   * `maxBackoffMs`; limits answered while a pause is already running belong to the same event.
   */
  async pauseCallBudget(
    key: string,
    params: { pauseMs: number; backoffMs: number; maxBackoffMs: number; memoryMs: number },
    clock?: Date
  ): Promise<{ pausedUntil: Date }> {
    const { pauseMs, backoffMs, maxBackoffMs, memoryMs } = params;
    const now = clock ?? '$$NOW';
    const pausedUntil = { $ifNull: ['$result.pausedUntil', new Date(0)] };
    const strikes = { $ifNull: ['$result.strikes', 0] };
    const result = await this.runCounterPipeline(key, [
      {
        $set: {
          _strikes: {
            $switch: {
              branches: [
                { case: { $gt: [pausedUntil, now] }, then: strikes },
                { case: { $gt: [{ $add: [pausedUntil, memoryMs] }, now] }, then: { $add: [strikes, 1] } },
              ],
              default: 1,
            },
          },
        },
      },
      {
        $set: {
          _until: {
            $max: [
              pausedUntil,
              {
                $add: [
                  now,
                  pauseMs,
                  {
                    $min: [
                      maxBackoffMs,
                      {
                        $multiply: [
                          backoffMs,
                          { $subtract: [{ $pow: [2, { $min: [{ $subtract: ['$_strikes', 1] }, 20] }] }, 1] },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      {
        $set: {
          result: { $mergeObjects: ['$result', { pausedUntil: '$_until', strikes: '$_strikes' }] },
          expiresAt: { $max: ['$expiresAt', { $add: ['$_until', memoryMs] }] },
        },
      },
      { $unset: ['_strikes', '_until'] },
    ]);
    if (!(result.pausedUntil instanceof Date)) {
      throw new Error(`Invalid call budget pause from MongoDB for key: ${key}`);
    }
    return { pausedUntil: result.pausedUntil };
  }

  /**
   * Books `holderId` its next turn on a shared timetable of `slotMs` slots, one holder per slot, so
   * the wait between turns stretches by itself as holders join. A holder whose turn has not come is
   * refused and keeps it; `rebook` moves a turn that could not be used. One slot in every
   * `openSlotEvery` is left for rebooked turns, so a newcomer is not queued behind a full timetable.
   * A holder that does not return within `graceMs` of its turn loses its place.
   */
  async bookTurn(
    key: string,
    holderId: string,
    params: { slotMs: number; graceMs: number; openSlotEvery: number } & (
      { minGapMs: number; rebook?: undefined } | { rebook: { notBefore: Date } }
    ),
    clock?: Date
  ): Promise<{ due: boolean; nextTurnAt: Date }> {
    const { slotMs, graceMs, openSlotEvery, rebook } = params;
    const nowMs = { $toLong: clock ?? '$$NOW' };
    const earliestMs = rebook
      ? { $max: [nowMs, { $literal: rebook.notBefore.getTime() }] }
      : { $add: [nowMs, params.minGapMs] };
    const result = await this.runCounterPipeline(key, [
      {
        $set: {
          _live: {
            $filter: {
              input: { $ifNull: ['$result.turns', []] },
              cond: { $gt: [{ $add: [{ $multiply: ['$$this.slot', slotMs] }, graceMs] }, nowMs] },
            },
          },
        },
      },
      {
        $set: {
          _mine: { $first: { $filter: { input: '$_live', cond: { $eq: ['$$this.id', { $literal: holderId }] } } } },
          _others: { $filter: { input: '$_live', cond: { $ne: ['$$this.id', { $literal: holderId }] } } },
          _first: { $toInt: { $ceil: { $divide: [earliestMs, slotMs] } } },
        },
      },
      {
        $set: {
          _due: rebook ? true : { $lte: [{ $multiply: [{ $ifNull: ['$_mine.slot', 0] }, slotMs] }, nowMs] },
          // Twice the holders plus two always contains a free slot, open slots skipped.
          _free: {
            $first: {
              $filter: {
                input: { $range: ['$_first', { $add: ['$_first', { $multiply: [2, { $size: '$_others' }] }, 2] }] },
                cond: {
                  $and: [
                    { $not: [{ $in: ['$$this', '$_others.slot'] }] },
                    ...(rebook ? [] : [{ $ne: [{ $mod: ['$$this', openSlotEvery] }, 0] }]),
                  ],
                },
              },
            },
          },
        },
      },
      { $set: { _slot: { $cond: ['$_due', '$_free', '$_mine.slot'] } } },
      {
        $set: {
          result: {
            turns: { $concatArrays: ['$_others', [{ id: { $literal: holderId }, slot: '$_slot' }]] },
            due: '$_due',
            slot: '$_slot',
          },
          expiresAt: {
            $max: ['$expiresAt', { $toDate: { $add: [{ $multiply: ['$_slot', slotMs] }, graceMs] } }],
          },
        },
      },
      { $unset: ['_live', '_mine', '_others', '_first', '_due', '_free', '_slot'] },
    ]);
    if (typeof result.slot !== 'number' || typeof result.due !== 'boolean') {
      throw new Error(`Invalid turn result from MongoDB for key: ${key}`);
    }
    return { due: result.due, nextTurnAt: new Date(result.slot * slotMs) };
  }
}

// minimize: false so a cache hit (findOne -> toJSON) returns `result` as stored; the default drops
// empty objects, e.g. a spend timeline bucket's `series: {}`.
const CacheSchema = new mongoose.Schema<ICacheDocument>(
  {
    key: { type: String, required: true, unique: true },
    result: { type: mongoose.Schema.Types.Mixed, required: true },
    expiresAt: { type: Date, required: true },
  },
  { minimize: false }
);

// Create the TTL index on expiresAt
CacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Cache: mongoose.Model<ICacheDocument> =
  mongoose.models.Cache || mongoose.model<ICacheDocument>('Cache', CacheSchema);

export const cacheRepository = new CacheRepository(Cache);
