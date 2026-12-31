import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { recordMementoFailureUsage, type MementoFailureUsageArgs } from './mementoFailureUsage';

const h = vi.hoisted(() => {
  const session = {
    withTransaction: vi.fn(),
    commitTransaction: vi.fn(),
    abortTransaction: vi.fn(),
    endSession: vi.fn(),
  };
  const users = { findOneAndUpdate: vi.fn() };
  const organizations = { updateOne: vi.fn(), findOne: vi.fn() };
  const events = { insertOne: vi.fn() };
  const client = { startSession: vi.fn(() => session) };
  const db = {
    collection: vi.fn((name: string) => ({ users, organizations, usageevents: events })[name]),
  };
  return {
    session,
    users,
    organizations,
    events,
    client,
    db,
    connection: { readyState: 1, db, getClient: vi.fn(() => client) },
    validationError: undefined as Error | undefined,
    active: false,
    steps: [] as string[],
  };
});

vi.mock('@bike4mind/database', () => ({
  User: { db: h.connection, collection: { name: 'users' } },
  Organization: { db: h.connection, collection: { name: 'organizations' } },
  orgMembershipFilter: (memberId: string) => ({ memberId }),
  UsageEvent: class {
    static db = h.connection;
    static collection = { name: 'usageevents' };
    constructor(private readonly input: object) {}
    validateSync() {
      return h.validationError;
    }
    toObject() {
      return { ...this.input };
    }
  },
}));

const userId = '507f1f77bcf86cd799439011';
const organizationId = '507f191e810c19729de860ea';
const args = (): MementoFailureUsageArgs => ({
  userId,
  usage: {
    provider: 'bedrock',
    model: 'anthropic.claude-test',
    providerInputTokens: 20,
    providerOutputTokens: 5,
    costUsd: 0.0001,
    status: 'error',
    rates: { tierKey: 0, input: 0.000001, output: 0.000016 },
    priceSource: 'literal',
    latencyMs: 12,
  },
  remainingTimeInMillis: () => 5_000,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.steps = [];
  h.active = false;
  h.validationError = undefined;
  h.connection.readyState = 1;
  h.users.findOneAndUpdate.mockImplementation(async () => {
    h.steps.push('user');
    return { _id: new mongoose.Types.ObjectId(userId) };
  });
  h.organizations.updateOne.mockImplementation(async () => {
    h.steps.push('organization');
    return { matchedCount: 1 };
  });
  h.events.insertOne.mockImplementation(async () => {
    h.steps.push('insert');
    return { acknowledged: true };
  });
  h.session.commitTransaction.mockImplementation(async () => {
    h.steps.push('commit');
    h.active = false;
  });
  h.session.abortTransaction.mockImplementation(async () => {
    h.steps.push('abort');
    h.active = false;
  });
  h.session.endSession.mockImplementation(async () => {
    h.steps.push('end');
  });
  h.session.withTransaction.mockImplementation(async (work: () => Promise<unknown>) => {
    h.active = true;
    try {
      return await work();
    } catch (error) {
      if (h.active) await h.session.abortTransaction();
      if (error instanceof mongoose.mongo.MongoError && error.hasErrorLabel('TransientTransactionError')) {
        h.active = true;
        return work();
      }
      throw error;
    }
  });
});

describe('memento failure recording', () => {
  it('records known provider usage with no credit or funding fields', async () => {
    const occurredAt = new Date('2026-01-02T03:04:05Z');
    expect(await recordMementoFailureUsage({ ...args(), occurredAt })).toEqual({ status: 'recorded' });
    const [event, options] = h.events.insertOne.mock.calls[0];
    expect(event).toMatchObject({
      userId,
      ownerId: userId,
      ownerType: 'User',
      requestId: expect.any(String),
      feature: 'operations',
      source: 'system',
      settledBasis: 'provider',
      creditsCharged: 0,
      inputTokens: 0,
      outputTokens: 0,
      providerInputTokens: 20,
      providerOutputTokens: 5,
      costUsd: 0.0001,
      createdAt: occurredAt,
      requestMeta: { operation: 'memento' },
    });
    expect(event).not.toHaveProperty('fundingBreakdown');
    expect(event).not.toHaveProperty('writtenOffCredits');
    expect(event).not.toHaveProperty('sessionId');
    expect(options).toEqual({ session: h.session, maxTimeMS: 500 });
    expect(h.steps).toEqual(['user', 'insert', 'commit', 'end']);
    expect(h.db.collection.mock.calls.map(([name]) => name)).toEqual(['users', 'organizations', 'usageevents']);
  });

  it('uses a live organization pointer without requiring organization ownership', async () => {
    h.users.findOneAndUpdate.mockResolvedValue({ _id: new mongoose.Types.ObjectId(userId), organizationId });
    expect(await recordMementoFailureUsage(args())).toEqual({ status: 'recorded' });
    expect(h.organizations.updateOne).toHaveBeenCalledWith(
      { _id: new mongoose.Types.ObjectId(organizationId), deletedAt: null, memberId: userId },
      { $inc: { __v: 1 } },
      { session: h.session, maxTimeMS: 500 }
    );
    expect(h.events.insertOne.mock.calls[0][0]).toMatchObject({ ownerId: organizationId, ownerType: 'Organization' });
  });

  it('guards all account erasure markers in the same session as insertion', async () => {
    await recordMementoFailureUsage(args());
    expect(h.users.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: new mongoose.Types.ObjectId(userId),
        deletedAt: null,
        'deletion.purgeStartedAt': null,
        'accountFilePurge.startedAt': null,
      },
      { $inc: { __v: 1 } },
      { projection: { _id: 1, organizationId: 1 }, returnDocument: 'after', session: h.session, maxTimeMS: 500 }
    );
  });

  it('limits the commit server-side and leaves session cleanup to the caller deadline', async () => {
    await recordMementoFailureUsage(args());
    expect(h.session.withTransaction).toHaveBeenCalledWith(expect.any(Function), {
      maxCommitTimeMS: 500,
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
    expect(h.session.endSession).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([0, 1, 1499, -1, NaN, Infinity, 1500.5])(
    'skips invalid or insufficient budget %s without DB work',
    async budget => {
      expect(await recordMementoFailureUsage({ ...args(), remainingTimeInMillis: () => budget })).toEqual({
        status: 'skipped',
        reason: 'insufficient_time',
      });
      expect(h.client.startSession).not.toHaveBeenCalled();
      expect(h.db.collection).not.toHaveBeenCalled();
    }
  );

  it('handles missing and throwing runtime clocks safely', async () => {
    expect(await recordMementoFailureUsage({ ...args(), remainingTimeInMillis: undefined! })).toMatchObject({
      status: 'skipped',
    });
    expect(
      await recordMementoFailureUsage({
        ...args(),
        remainingTimeInMillis: () => {
          throw new Error('clock');
        },
      })
    ).toMatchObject({ status: 'skipped' });
    expect(h.client.startSession).not.toHaveBeenCalled();
  });

  it.each([
    'creditsCharged',
    'fundingBreakdown',
    'writtenOffCredits',
    'prompt',
    'error',
    'providerRequestId',
    'userName',
  ])('rejects injected %s before persistence', async field => {
    const input = args();
    Object.assign(input.usage, { [field]: field === 'creditsCharged' ? 1 : 'private' });
    expect(await recordMementoFailureUsage(input)).toEqual({ status: 'skipped', reason: 'invalid_usage' });
    expect(h.client.startSession).not.toHaveBeenCalled();
  });

  it.each([
    { providerInputTokens: -1 },
    { providerOutputTokens: Infinity },
    { costUsd: NaN },
    { costUsd: -1 },
    { cacheWrite1hTokens: 10, cacheWriteTokens: 1 },
    { rates: { tierKey: 0, input: -1, output: 0 } },
    { turnUsage: [{ inputTokens: -1, outputTokens: 1, tierKey: 0 }] },
    { model: 'private model content' },
    { provider: 'not-a-backend' },
  ])('rejects invalid numerical or model facts %s', async invalid => {
    expect(await recordMementoFailureUsage({ ...args(), usage: { ...args().usage, ...invalid } })).toEqual({
      status: 'skipped',
      reason: 'invalid_usage',
    });
    expect(h.events.insertOne).not.toHaveBeenCalled();
  });

  it('does not fabricate usage or price missing facts', async () => {
    const input = args();
    delete input.usage.providerInputTokens;
    delete input.usage.providerOutputTokens;
    expect(await recordMementoFailureUsage(input)).toEqual({ status: 'skipped', reason: 'invalid_usage' });
    const missingCost = args();
    delete (missingCost.usage as Partial<typeof missingCost.usage>).costUsd;
    expect(await recordMementoFailureUsage(missingCost)).toEqual({ status: 'skipped', reason: 'invalid_usage' });
    expect(h.events.insertOne).not.toHaveBeenCalled();
  });

  it('allows observed cache-only usage and explicit genuine zero cost', async () => {
    const input = args();
    delete input.usage.providerInputTokens;
    delete input.usage.providerOutputTokens;
    input.usage.cachedInputTokens = 100;
    input.usage.costUsd = 0;
    expect(await recordMementoFailureUsage(input)).toEqual({ status: 'recorded' });
    expect(h.events.insertOne.mock.calls[0][0]).not.toHaveProperty('providerInputTokens');
  });

  it.each(['error', 'timeout', 'refusal'] as const)('preserves %s as the failure status', async status => {
    expect(await recordMementoFailureUsage({ ...args(), usage: { ...args().usage, status } })).toEqual({
      status: 'recorded',
    });
    expect(h.events.insertOne.mock.calls[0][0].status).toBe(status);
  });

  it('skips missing or erasing owners without insertion', async () => {
    h.users.findOneAndUpdate.mockResolvedValue(null);
    expect(await recordMementoFailureUsage(args())).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
    expect(h.events.insertOne).not.toHaveBeenCalled();
    expect(h.session.abortTransaction).toHaveBeenCalledOnce();
  });

  it.each([organizationId, 'invalid'])(
    'never falls back to personal attribution for unavailable organization %s',
    async organization => {
      h.users.findOneAndUpdate.mockResolvedValue({
        _id: new mongoose.Types.ObjectId(userId),
        organizationId: organization,
      });
      h.organizations.updateOne.mockResolvedValue({ matchedCount: 0 });
      h.organizations.findOne.mockResolvedValue(null);
      expect(await recordMementoFailureUsage(args())).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
      expect(h.events.insertOne).not.toHaveBeenCalled();
    }
  );

  it('does not replay a transaction after a transient insertion error', async () => {
    const failure = new mongoose.mongo.MongoServerError({
      message: 'private',
      errorLabels: ['TransientTransactionError'],
    });
    expect(failure.hasErrorLabel('TransientTransactionError')).toBe(true);
    h.events.insertOne.mockRejectedValue(failure);
    expect(await recordMementoFailureUsage(args())).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(h.events.insertOne).toHaveBeenCalledOnce();
    expect(h.users.findOneAndUpdate).toHaveBeenCalledOnce();
    expect(h.session.endSession).toHaveBeenCalledExactlyOnceWith();
  });

  it('never retries insertion after commit acknowledgement loss', async () => {
    h.session.commitTransaction.mockImplementation(async () => {
      h.active = false;
      throw new Error('private commit details');
    });
    expect(await recordMementoFailureUsage(args())).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(h.events.insertOne).toHaveBeenCalledOnce();
    expect(h.session.commitTransaction).toHaveBeenCalledOnce();
  });

  it('returns sanitized uncertainty when cleanup rejects', async () => {
    h.session.endSession.mockRejectedValue(new Error('private cleanup details'));
    expect(await recordMementoFailureUsage(args())).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(h.events.insertOne).toHaveBeenCalledOnce();
  });

  it('preserves abort and cleanup headroom if runtime drops before insertion', async () => {
    let remaining = 5000;
    h.users.findOneAndUpdate.mockImplementation(async () => {
      remaining = 999;
      return { _id: new mongoose.Types.ObjectId(userId) };
    });
    expect(await recordMementoFailureUsage({ ...args(), remainingTimeInMillis: () => remaining })).toEqual({
      status: 'skipped',
      reason: 'insufficient_time',
    });
    expect(h.events.insertOne).not.toHaveBeenCalled();
    expect(h.session.abortTransaction).toHaveBeenCalledOnce();
    expect(h.session.endSession).toHaveBeenCalledOnce();
  });

  describe('caller deadline', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns uncertainty at the deadline and starts no write once the stalled read settles', async () => {
      vi.useFakeTimers();
      let release!: (owner: { _id: mongoose.Types.ObjectId }) => void;
      h.users.findOneAndUpdate.mockImplementation(
        () =>
          new Promise(resolve => {
            release = resolve;
          })
      );
      const settled = vi.fn();
      const pending = recordMementoFailureUsage(args()).then(result => {
        settled(result);
        return result;
      });
      await vi.advanceTimersByTimeAsync(1_099);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ status: 'unknown', reason: 'persistence_failed' });
      expect(h.session.endSession).not.toHaveBeenCalled();

      release({ _id: new mongoose.Types.ObjectId(userId) });
      await vi.waitFor(() => expect(h.session.endSession).toHaveBeenCalledOnce());
      expect(h.events.insertOne).not.toHaveBeenCalled();
      expect(h.session.commitTransaction).not.toHaveBeenCalled();
      expect(h.steps).toEqual(['abort', 'end']);
    });

    it('returns uncertainty at the deadline when session cleanup stalls after commit', async () => {
      vi.useFakeTimers();
      h.session.endSession.mockImplementation(() => new Promise(() => {}));
      const pending = recordMementoFailureUsage(args());
      await vi.advanceTimersByTimeAsync(1_100);
      expect(await pending).toEqual({ status: 'unknown', reason: 'persistence_failed' });
      expect(h.steps).toEqual(['user', 'insert', 'commit']);
    });
  });

  it('takes a deep snapshot before awaiting owner identity', async () => {
    const input = args();
    h.users.findOneAndUpdate.mockImplementation(async () => {
      input.usage.costUsd = 999;
      input.usage.rates!.input = 999;
      return { _id: new mongoose.Types.ObjectId(userId) };
    });
    expect(await recordMementoFailureUsage(input)).toEqual({ status: 'recorded' });
    expect(h.events.insertOne.mock.calls[0][0]).toMatchObject({ costUsd: 0.0001, rates: { input: 0.000001 } });
  });

  it('uses a separate event identity for separate actual recording attempts', async () => {
    await recordMementoFailureUsage(args());
    await recordMementoFailureUsage(args());
    const [first, second] = h.events.insertOne.mock.calls.map(call => call[0]);
    expect(String(first._id)).not.toBe(String(second._id));
    expect(first.requestId).not.toBe(second.requestId);
  });

  it('skips invalid owner, dates and unavailable connections without persistence', async () => {
    expect(await recordMementoFailureUsage({ ...args(), userId: 'bad' })).toMatchObject({ reason: 'invalid_owner' });
    expect(await recordMementoFailureUsage({ ...args(), occurredAt: new Date(NaN) })).toMatchObject({
      reason: 'invalid_usage',
    });
    h.connection.readyState = 0;
    expect(await recordMementoFailureUsage(args())).toMatchObject({ reason: 'database_unavailable' });
    expect(h.client.startSession).not.toHaveBeenCalled();
  });
});
