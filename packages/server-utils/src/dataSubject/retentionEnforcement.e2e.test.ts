import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Schema } from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { DELETED_USER_NAME, DELETED_USER_OBJECT_ID } from './placeholder';
import { enforceRetention } from './retentionEnforcement';
import type { DataHolderRegistry } from './types';

const Ledger = mongoose.model(
  'RetentionFixtureLedger',
  new Schema(
    {
      ownerId: { type: Schema.Types.ObjectId, required: true },
      ownerType: { type: String, required: true },
      actor: { userId: String, name: { type: String, required: true } },
      campaign: String,
    },
    { timestamps: true }
  )
);

const registry: DataHolderRegistry = {
  RetentionFixtureLedger: {
    kind: 'holder',
    references: [
      {
        path: 'ownerId',
        matchBy: 'userId',
        where: { ownerType: 'User' },
        action: 'retain',
        reason: 'Bookkeeping law',
        retention: { expiresBy: 'policy', years: 10, from: 'the financial year end', countsFrom: 'financialYearEnd' },
        alsoRedact: ['campaign'],
      },
      {
        path: 'actor.userId',
        matchBy: 'userId',
        action: 'retain',
        reason: 'Security record',
        retention: { expiresBy: 'policy', years: 7, from: 'the action', countsFrom: 'recordDate' },
        identifies: ['actor.name'],
      },
    ],
  },
};
const anchorFields = { RetentionFixtureLedger: 'updatedAt' };

const NOW = new Date('2040-01-01T00:00:00Z');
// Past the financial cutoff (2040 - 10 years - 1 year).
const TWELVE_YEARS_AGO = new Date('2028-01-01T00:00:00Z');
const EIGHT_YEARS_AGO = new Date('2032-01-01T00:00:00Z');
const ERASED = new mongoose.Types.ObjectId();
const LIVING = new mongoose.Types.ObjectId();

// A numeric argument sets the id's timestamp; the rest stays unique.
const idAt = (date: Date) => new mongoose.Types.ObjectId(Math.floor(date.getTime() / 1000));

async function insertLedger(date: Date, fields: Record<string, unknown>) {
  const _id = idAt(date);
  await Ledger.collection.insertOne({ _id, createdAt: date, updatedAt: date, ownerType: 'User', ...fields });
  return _id;
}

const existingUserIds = async (ids: readonly mongoose.Types.ObjectId[]) =>
  new Set(ids.map(String).filter(id => id === String(LIVING)));

const run = (mode: 'shadow' | 'enforce') =>
  enforceRetention({ mode, now: NOW, registry, anchorFields, existingUserIds });

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryReplSet | undefined;

beforeAll(async () => {
  mongoServer = await createMongoReplSet();
  await mongoose.connect(mongoServer.getUri());
  await settleAutoIndexBuilds(mongoose);
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('enforceRetention', () => {
  it('counts in shadow mode and writes nothing', async () => {
    const id = await insertLedger(TWELVE_YEARS_AGO, {
      ownerId: ERASED,
      actor: { userId: String(ERASED), name: 'Erased Person' },
    });

    const result = await run('shadow');

    expect(result.targets.map(({ path, expired, anonymized }) => ({ path, expired, anonymized }))).toEqual(
      expect.arrayContaining([
        { path: 'ownerId', expired: 1, anonymized: 0 },
        { path: 'actor.userId', expired: 1, anonymized: 0 },
      ])
    );
    const stored = await Ledger.collection.findOne({ _id: id });
    expect(stored?.ownerId).toEqual(ERASED);
    expect(stored?.actor).toEqual({ userId: String(ERASED), name: 'Erased Person' });
  });

  it('anonymizes an erased person once the period has ended, with the fields that describe them', async () => {
    const id = await insertLedger(TWELVE_YEARS_AGO, {
      ownerId: ERASED,
      campaign: 'spring',
      actor: { userId: String(ERASED), name: 'Erased Person' },
    });

    const result = await run('enforce');

    expect(result.failures).toEqual([]);
    const stored = await Ledger.collection.findOne({ _id: id });
    expect(stored?.ownerId).toEqual(DELETED_USER_OBJECT_ID);
    expect(stored).not.toHaveProperty('campaign');
    expect(stored?.actor).toEqual({ userId: '0'.repeat(24), name: DELETED_USER_NAME });
    expect((await run('enforce')).targets.every(target => target.expired === 0)).toBe(true);
  });

  it('keeps a living account, a period still running, a system actor and a non-user owner', async () => {
    const living = await insertLedger(TWELVE_YEARS_AGO, {
      ownerId: LIVING,
      actor: { userId: String(LIVING), name: 'Living Person' },
    });
    // Eight years: past the 7-year actor period, inside the 10-year financial one.
    const running = await insertLedger(EIGHT_YEARS_AGO, {
      ownerId: ERASED,
      actor: { userId: 'system:retention', name: 'System' },
    });
    const organization = await insertLedger(TWELVE_YEARS_AGO, {
      ownerId: ERASED,
      ownerType: 'Organization',
      actor: { userId: String(LIVING), name: 'Living Person' },
    });

    const result = await run('enforce');

    expect(result.targets.find(target => target.path === 'ownerId')?.heldByLivingAccount).toBe(1);
    expect((await Ledger.collection.findOne({ _id: living }))?.ownerId).toEqual(LIVING);
    expect((await Ledger.collection.findOne({ _id: running }))?.ownerId).toEqual(ERASED);
    expect((await Ledger.collection.findOne({ _id: running }))?.actor.userId).toBe('system:retention');
    expect((await Ledger.collection.findOne({ _id: organization }))?.ownerId).toEqual(ERASED);
  });

  it('reports a policy reference it cannot anchor and keeps it', async () => {
    const result = await enforceRetention({ mode: 'enforce', now: NOW, registry, anchorFields: {}, existingUserIds });

    expect(result.targets).toEqual([]);
    expect(result.gaps).toEqual([
      { model: 'RetentionFixtureLedger', path: 'ownerId', reason: 'noAnchorField' },
      { model: 'RetentionFixtureLedger', path: 'actor.userId', reason: 'noAnchorField' },
    ]);
  });

  it('stops at the deadline and says the run is incomplete', async () => {
    await insertLedger(TWELVE_YEARS_AGO, { ownerId: ERASED, actor: { userId: String(ERASED), name: 'Erased' } });

    const result = await enforceRetention({
      mode: 'enforce',
      now: NOW,
      registry,
      anchorFields,
      existingUserIds,
      deadline: 0,
    });

    expect(result.incomplete).toBe(true);
    expect((await Ledger.collection.findOne({}))?.ownerId).toEqual(ERASED);
  });
});
