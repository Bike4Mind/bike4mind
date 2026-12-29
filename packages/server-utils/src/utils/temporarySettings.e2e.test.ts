import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import type { TemporarySettingChange } from '@bike4mind/common';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// A real replica set: only it can show that the row and its audit entry commit together, and that of two
// concurrent runs one wins.

const materialize = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('./publicSettingsArtifact', () => ({ materializePublicSettingsArtifact: materialize }));
const invalidateSettingsCache = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  invalidateSettingsCache,
}));

import { AdminSettings } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import type { AdminAuditWriter } from './adminAudit';
import { endDueTemporarySettings, endTemporaryChange } from './temporarySettings';

const NUMBER_KEY = 'MaxContentLength';
const FLAG_KEY = 'EnableMementos';
const now = new Date('2027-01-04T09:30:00Z');
const past = new Date('2027-01-04T09:29:00Z');
const future = new Date('2027-01-04T09:31:00Z');

let replSet: MongoMemoryReplSet;
const rows = () => mongoose.connection.collection('adminsettings');
const audits = () => mongoose.connection.collection('test_audits');
const readRow = (settingName: string) => rows().findOne({ settingName });

const seed = (settingName: string, settingValue: unknown, marker: Partial<TemporarySettingChange> = {}) =>
  rows().insertOne({
    settingName,
    settingValue,
    temporaryChange: {
      value: settingValue,
      previousValue: 200,
      hadRow: true,
      endsAt: past,
      setBy: { userId: 'u1', name: 'Alex' },
      ...marker,
    },
  });

// Stores through the ambient transaction, so an entry survives only if its transaction commits.
const auditModel = () =>
  mongoose.models.TestAudit ??
  mongoose.model('TestAudit', new mongoose.Schema({ entry: mongoose.Schema.Types.Mixed }), 'test_audits');
const write = vi.fn<AdminAuditWriter>(async input => {
  await auditModel().create({ entry: JSON.parse(JSON.stringify(input)) });
  return null;
});
const logger = { info: vi.fn(), error: vi.fn() };
const sweep = () => endDueTemporarySettings({ write, logger, now });

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  auditModel();
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await rows().deleteMany({});
  await audits().deleteMany({});
  await mongoose.connection.collection('adminauditlogs').deleteMany({});
});

describe('endDueTemporarySettings', () => {
  it('puts a number and an on/off setting back, and records who set them', async () => {
    await seed(NUMBER_KEY, 5);
    await seed(FLAG_KEY, true, { previousValue: false });

    expect(await sweep()).toEqual({ reverted: [NUMBER_KEY, FLAG_KEY], superseded: [], failed: [] });

    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 200 });
    expect(await readRow(NUMBER_KEY)).not.toHaveProperty('temporaryChange');
    expect(await readRow(FLAG_KEY)).toMatchObject({ settingValue: false });
    const [first] = await audits().find().toArray();
    expect(first.entry).toMatchObject({
      action: 'settings.admin_settings.updated',
      summary: expect.stringContaining('Alex'),
      changes: [{ field: NUMBER_KEY, before: 5, after: 200 }],
      details: { temporaryChange: { setBy: { userId: 'u1', name: 'Alex' }, endsAt: past.toISOString() } },
    });
    expect(invalidateSettingsCache.mock.calls).toEqual([[NUMBER_KEY], [FLAG_KEY]]);
  });

  it('deletes the row when nothing was saved before', async () => {
    await seed(NUMBER_KEY, 5, { hadRow: false, previousValue: null });
    await sweep();
    // The raw collection: a soft-deleted tombstone would still be found here.
    expect(await readRow(NUMBER_KEY)).toBeNull();
    expect((await audits().find().toArray())[0].entry.changes).toEqual([{ field: NUMBER_KEY, before: 5, after: null }]);
  });

  it('leaves a change that is not due yet', async () => {
    await seed(NUMBER_KEY, 5, { endsAt: future });
    expect(await sweep()).toEqual({ reverted: [], superseded: [], failed: [] });
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 5, temporaryChange: { value: 5 } });
  });

  it('keeps a newer value written without the settings route, and drops the marker', async () => {
    await seed(NUMBER_KEY, 5);
    await AdminSettings.updateOne({ settingName: NUMBER_KEY }, { $set: { settingValue: 50 } });
    expect(await sweep()).toEqual({ reverted: [], superseded: [NUMBER_KEY], failed: [] });
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 50 });
    expect(await readRow(NUMBER_KEY)).not.toHaveProperty('temporaryChange');
    expect(write).not.toHaveBeenCalled();
  });

  it('puts it back once when two runs overlap', async () => {
    await seed(NUMBER_KEY, 5);
    await seed(FLAG_KEY, true, { hadRow: false, previousValue: null });
    const results = await Promise.all([sweep(), sweep()]);
    expect(results.flatMap(result => result.reverted).sort()).toEqual([FLAG_KEY, NUMBER_KEY].sort());
    expect(results.flatMap(result => result.failed)).toEqual([]);
    expect(await audits().countDocuments()).toBe(2);
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 200 });
    expect(await readRow(FLAG_KEY)).toBeNull();
  });

  it('rolls back a setting whose audit entry fails, finishes the others, and retries it next run', async () => {
    await seed(NUMBER_KEY, 5);
    await seed(FLAG_KEY, true, { previousValue: false });
    write.mockRejectedValueOnce(new Error('audit down'));

    expect(await sweep()).toEqual({ reverted: [FLAG_KEY], superseded: [], failed: [NUMBER_KEY] });
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 5, temporaryChange: { value: 5 } });
    expect(logger.error).toHaveBeenCalledTimes(1);

    expect(await sweep()).toMatchObject({ reverted: [NUMBER_KEY], failed: [] });
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 200 });
  });

  it('refreshes the public artifact again when the run that changed it could not', async () => {
    await seed('enforceMFA', true, { previousValue: false });
    materialize.mockRejectedValueOnce(new Error('storage down'));
    await expect(sweep()).rejects.toThrow('storage down');
    const auditLog = mongoose.connection.collection('adminauditlogs');
    const target = { kind: 'settings', id: 'enforceMFA', displayName: 'enforceMFA' };
    await auditLog.insertOne({ target, occurredAt: now });

    await sweep();
    expect(materialize).toHaveBeenCalledTimes(2);
    await endDueTemporarySettings({ write, logger, now: new Date(now.getTime() + 31 * 60 * 1000) });
    expect(materialize).toHaveBeenCalledTimes(2);
  });

  it('refreshes the public artifact only when a public setting went back', async () => {
    await seed(NUMBER_KEY, 5);
    await sweep();
    expect(materialize).not.toHaveBeenCalled();
    await seed('enforceMFA', true, { previousValue: false });
    await sweep();
    expect(materialize).toHaveBeenCalledTimes(1);
  });
});

describe('endTemporaryChange', () => {
  const describeChange = () => ({ summary: 'ended early' });

  it('ends a change early', async () => {
    await seed(NUMBER_KEY, 5, { endsAt: future });
    expect(await endTemporaryChange(NUMBER_KEY, { write, describe: describeChange })).toBe('reverted');
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 200 });
  });

  it('does nothing without a marker', async () => {
    await rows().insertOne({ settingName: NUMBER_KEY, settingValue: 5 });
    expect(await endTemporaryChange(NUMBER_KEY, { write, describe: describeChange })).toBe('none');
    expect(await endTemporaryChange('EnableArtifacts', { write, describe: describeChange })).toBe('none');
    expect(await readRow(NUMBER_KEY)).toMatchObject({ settingValue: 5 });
  });
});
