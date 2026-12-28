import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import { TEMPORARY_SETTING_MAX_MS, TEMPORARY_SETTING_RANGE_MESSAGE } from '@bike4mind/common';

/** Temporary saves through the real route, model and transaction. */

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({
    use() {
      return this;
    },
    put: (handler: (...a: unknown[]) => unknown) => handler,
  }),
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (handler: (...a: unknown[]) => unknown) => handler,
}));
const actor = vi.hoisted(() => ({ userId: 'u1', name: 'Alex', email: 'alex@example.com' }));
const recordAdminAction = vi.hoisted(() => vi.fn((..._args: unknown[]) => Promise.resolve(null)));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: recordAdminAction,
  resolveAdminAuditFromRequest: vi.fn(() => Promise.resolve({ actor })),
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { SECRET_ENCRYPTION_KEY: 'a'.repeat(64) } }));
vi.mock('@bike4mind/server-utils/utils/publicSettingsArtifact', () => ({
  materializePublicSettingsArtifactSafe: vi.fn(() => Promise.resolve()),
}));

import handler from '../update';

const KEY = 'MaxContentLength';
const HOUR_MS = 60 * 60 * 1000;
const inMs = (ms: number) => ({ temporary: { until: new Date(Date.now() + ms).toISOString() } });

const put = async (body: Record<string, unknown>) => {
  const json = vi.fn((x: unknown) => x);
  const req = {
    user: { id: 'u1', isAdmin: true },
    ability: { can: () => true },
    body: { key: KEY, ...body },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const res = { json, status: () => res };
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return json.mock.calls[0][0];
};
const rows = () => mongoose.connection.collection('adminsettings');
const readRow = (settingName = KEY) => rows().findOne({ settingName });
const lastAudit = () => recordAdminAction.mock.calls.at(-1)?.[1];

let replSet: MongoMemoryReplSet;
beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
afterEach(async () => {
  await rows().deleteMany({});
  vi.clearAllMocks();
});

describe('settings/update temporary values', () => {
  it('stores the value it replaced, the end time and who set it', async () => {
    await put({ value: 200 });
    await put({ value: 5, ...inMs(HOUR_MS) });
    expect(await readRow()).toMatchObject({
      settingValue: 5,
      temporaryChange: {
        value: 5,
        previousValue: 200,
        hadRow: true,
        endsAt: expect.any(Date),
        setBy: { userId: 'u1', name: 'Alex' },
      },
    });
    expect(lastAudit()).toMatchObject({
      summary: `updated ${KEY} temporarily`,
      details: { temporaryChange: { goesBackTo: 200 } },
    });
  });

  it('keeps the original value when a temporary value is changed or extended', async () => {
    await put({ value: 200 });
    await put({ value: 5, ...inMs(HOUR_MS) });
    await put({ value: 8, ...inMs(2 * HOUR_MS) });
    await put({ value: 8, ...inMs(3 * HOUR_MS) });
    expect((await readRow())?.temporaryChange).toMatchObject({ value: 8, previousValue: 200, hadRow: true });
  });

  it('takes the replaced value, not the older one, after another writer changed the setting', async () => {
    await put({ value: 200 });
    await put({ value: 5, ...inMs(HOUR_MS) });
    await rows().updateOne({ settingName: KEY }, { $set: { settingValue: 50 } });
    await put({ value: 5, ...inMs(HOUR_MS) });
    expect((await readRow())?.temporaryChange).toMatchObject({ previousValue: 50 });
  });

  it('an ordinary save ends the temporary change', async () => {
    await put({ value: 5, ...inMs(HOUR_MS) });
    await put({ value: 7 });
    expect(await readRow()).toMatchObject({ settingValue: 7 });
    expect(await readRow()).not.toHaveProperty('temporaryChange');
  });

  it('goes back early, to the previous value or to no row', async () => {
    await put({ value: 200 });
    await put({ value: 5, ...inMs(HOUR_MS) });
    expect(await put({ goBack: true })).toMatchObject({ settingValue: 200 });
    expect(await readRow()).not.toHaveProperty('temporaryChange');
    expect(lastAudit()).toMatchObject({ changes: [{ field: KEY, before: 5, after: 200 }] });

    await rows().deleteMany({});
    await put({ value: 5, ...inMs(HOUR_MS) });
    expect(await put({ goBack: true })).toEqual({ settingName: KEY, settingValue: null });
    expect(await readRow()).toBeNull();
  });

  it('refuses to go back once another writer changed the value, and keeps that value', async () => {
    await put({ value: 5, ...inMs(HOUR_MS) });
    await rows().updateOne({ settingName: KEY }, { $set: { settingValue: 50 } });
    await expect(put({ goBack: true })).rejects.toThrow('This setting has already changed');
    expect(await readRow()).toMatchObject({ settingValue: 50 });
  });

  it.each([
    ['too soon', 14 * 60 * 1000],
    ['too late', TEMPORARY_SETTING_MAX_MS + HOUR_MS],
    ['in the past', -HOUR_MS],
  ])('refuses an end time that is %s', async (_label, offset) => {
    await expect(put({ value: 5, ...inMs(offset) })).rejects.toThrow(TEMPORARY_SETTING_RANGE_MESSAGE);
    expect(await readRow()).toBeNull();
  });

  it('refuses a malformed end time', async () => {
    await expect(put({ value: 5, temporary: { until: 'tomorrow' } })).rejects.toThrow();
    await expect(put({ value: 5, temporary: {} })).rejects.toThrow();
    expect(await readRow()).toBeNull();
  });

  it.each([
    ['pricePerCredit', 0.01],
    ['signupGrantInitialCredits', 5],
    ['enforceCredits', true],
    ['defaultTags', 'beta'],
    ['enforceMFA', true],
  ])('refuses a temporary value for %s', async (key, value) => {
    await expect(put({ key, value, ...inMs(HOUR_MS) })).rejects.toThrow("can't be changed temporarily");
    expect(await readRow(key)).toBeNull();
  });

  it('refuses a temporary value equal to the one it goes back to', async () => {
    await put({ value: 200 });
    await expect(put({ value: 200, ...inMs(HOUR_MS) })).rejects.toThrow('different from the one it goes back to');
  });
});
