import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { StatusExternalTransition, StatusRunState, STATUS_RUN_STATE_ID } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { ingestExternalReading } from './externalIngest';
import type { ExternalCheckFile } from './registry';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const T0 = new Date('2026-03-10T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const file = (state: 'up' | 'down', seq: number, since: Date, checkedAt: Date): ExternalCheckFile => ({
  schemaVersion: 1,
  seq,
  state,
  since: since.toISOString(),
  checkedAt: checkedAt.toISOString(),
});
const transitions = () =>
  StatusExternalTransition.find({})
    .sort({ at: 1 })
    .lean()
    .then(rows => rows.map(r => ({ at: r.at, state: r.state })));
const runState = () => StatusRunState.findById(STATUS_RUN_STATE_ID).lean();

let database: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  database = await createMongoServer();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await StatusExternalTransition.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

beforeEach(async () => {
  await Promise.all([StatusExternalTransition.deleteMany({}), StatusRunState.deleteMany({})]);
  await StatusRunState.ensureRunState();
});

describe('ingestExternalReading', () => {
  it('records a row only when the reading changes, dated from the watcher since', async () => {
    await ingestExternalReading(file('up', 1, at(-300), at(0)), at(10));
    await ingestExternalReading(file('up', 2, at(-300), at(60)), at(70));
    const flip = await ingestExternalReading(file('down', 3, at(110), at(120)), at(130));

    expect(flip.inserted).toEqual([{ at: at(110), state: 'down' }]);
    expect(await transitions()).toEqual([
      { at: at(-300), state: 'up' },
      { at: at(110), state: 'down' },
    ]);
    const state = await runState();
    expect(state?.lastExternalSeq).toBe(3);
    expect(state?.externalReading).toMatchObject({ state: 'down', seq: 3, since: at(110), checkedAt: at(120) });
    expect(state?.dirtyDays).toEqual(['2026-03-10']);
  });

  it('inserts once when two ticks ingest the same flip', async () => {
    const down = file('down', 1, at(0), at(0));
    const [first, second] = await Promise.all([ingestExternalReading(down, at(5)), ingestExternalReading(down, at(5))]);
    expect(first.inserted.length + second.inserted.length).toBe(1);
    expect(await StatusExternalTransition.countDocuments()).toBe(1);
  });

  it('turns unknown once the file is more than 180 s old, dated when it went stale', async () => {
    const up = file('up', 1, at(0), at(0));
    expect((await ingestExternalReading(up, at(180))).reading).toBe('up');
    const stale = await ingestExternalReading(up, at(181));
    expect(stale).toMatchObject({ reading: 'unknown', ageSeconds: 181 });
    expect(await transitions()).toEqual([
      { at: at(0), state: 'up' },
      { at: at(180), state: 'unknown' },
    ]);
  });

  it('records nothing for a first reading that is unknown, and marks a lost file unknown afterwards', async () => {
    const missing = await ingestExternalReading(null, at(0));
    expect(missing).toMatchObject({ reading: 'unknown', ageSeconds: null, inserted: [] });
    await ingestExternalReading(file('up', 1, at(0), at(0)), at(10));
    await ingestExternalReading(null, at(70));
    expect((await transitions()).map(t => t.state)).toEqual(['up', 'unknown']);
  });

  it('keeps a new row after the latest one and never in the future', async () => {
    await ingestExternalReading(file('down', 1, at(100), at(100)), at(100));
    await ingestExternalReading(file('up', 2, at(50), at(110)), at(110));
    expect(await transitions()).toEqual([
      { at: at(100), state: 'down' },
      { at: new Date(at(100).getTime() + 1), state: 'up' },
    ]);
    await StatusExternalTransition.deleteMany({});
    await ingestExternalReading(file('up', 3, at(500), at(130)), at(130));
    expect(await transitions()).toEqual([{ at: at(130), state: 'up' }]);
  });

  it('warns on a seq that went backwards but still follows the watcher', async () => {
    await ingestExternalReading(file('up', 40, at(0), at(0)), at(5));
    const restarted = await ingestExternalReading(file('down', 1, at(60), at(60)), at(65));
    expect(restarted.warnings).toEqual(['external_seq_regressed']);
    expect(restarted.reading).toBe('down');
    expect((await runState())?.lastExternalSeq).toBe(1);
  });
});
