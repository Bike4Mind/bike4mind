import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MAX_INCIDENT_UPDATES, projectPublicSnapshot, type PublicBreakglassEntry } from '@bike4mind/common/status';
import {
  StatusBreakGlassQuarantine,
  StatusComponent,
  StatusIncident,
  StatusRunState,
  STATUS_RUN_STATE_ID,
} from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../database/src/__test__/createMongoServer';
import { projectionInput } from '../__fixtures__/projectionInput';
import { breakGlassEntryHash, journalKey } from './entryHash';
import { reconcileBreakGlass, type BreakGlassSource } from './reconcile';

const ACCOUNT_ID = '0'.repeat(12);
const ARN = ['arn', 'aws'].join(':');

vi.mock('../../utils/config', () => ({ Config: { STAGE: 'test' } }));
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const NOW = new Date('2026-03-10T12:00:00Z');
const AT = '2026-03-10T11:55:00Z';
const arn = (user: string) => `${ARN}:iam::${ACCOUNT_ID}:user/${user}`;

const entry = (seq: number, overrides: Partial<PublicBreakglassEntry> = {}): PublicBreakglassEntry => ({
  id: 'bgincide01',
  kind: 'incident',
  title: 'Chat replies are slow',
  status: 'investigating',
  impact: 'minor',
  components: [{ slug: 'web-app', impact: 'degraded' }],
  startedAt: AT,
  resolvedAt: null,
  scheduledStartAt: null,
  scheduledEndAt: null,
  completedEarlyAt: null,
  updatedAt: AT,
  updateCount: 1,
  latestUpdates: [
    {
      id: `u_update${seq}`,
      at: AT,
      status: 'investigating',
      body: 'Looking into it.',
      edited: false,
      truncated: false,
    },
  ],
  writtenSeq: seq,
  journalNonce: `nonce-${String(seq).padStart(20, '0')}`,
  ...overrides,
});

interface Fake {
  entries: unknown[];
  journal: Map<string, string>;
  externalOverride?: { writtenSeq: number; ignoreUntil: string } | null;
  missing?: boolean;
  summary?: string;
}
let fake: Fake;

const journal = (value: PublicBreakglassEntry, user = 'alice', overrides: Record<string, unknown> = {}) => {
  const key = journalKey(user, new Date(AT), value.journalNonce);
  const record = {
    entry: value,
    entryHash: breakGlassEntryHash(value),
    actorId: arn(user),
    writtenAt: AT,
    ...overrides,
  };
  fake.journal.set(key, JSON.stringify(record));
  return key;
};

const source: BreakGlassSource = {
  async readBreakglass() {
    if (fake.missing) return null;
    const seqs = fake.entries.map(e => (e as { writtenSeq?: number }).writtenSeq ?? 0);
    const body = {
      schemaVersion: 1,
      seq: Math.max(0, ...seqs),
      updatedAt: AT,
      entries: fake.entries,
      externalOverride: fake.externalOverride ?? null,
    };
    return { status: 200, body: JSON.stringify(body) };
  },
  async readSummary() {
    return fake.summary ?? null;
  },
  async accountId() {
    return ACCOUNT_ID;
  },
  async findJournal(nonce) {
    return [...fake.journal].filter(([key]) => key.endsWith(`-${nonce}.json`)).map(([key, body]) => ({ key, body }));
  },
};

const run = () => reconcileBreakGlass({ source, now: NOW, linkHosts: [] });
const appliedSeq = async () =>
  (await StatusRunState.findById(STATUS_RUN_STATE_ID).lean<{ breakglassAppliedSeq: number }>())?.breakglassAppliedSeq;

let database: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  database = await createMongoServer();
  await mongoose.connect(database.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});
beforeEach(async () => {
  fake = { entries: [], journal: new Map() };
  await Promise.all([
    StatusBreakGlassQuarantine.deleteMany({}),
    StatusComponent.deleteMany({}),
    StatusIncident.deleteMany({}),
    StatusRunState.deleteMany({}),
  ]);
  await StatusComponent.create({
    key: 'web-app-key',
    publicSlug: 'web-app',
    source: 'core',
    name: 'Web app',
    group: 'platform',
    order: 100,
    visibility: 'public',
    monitoring: 'manual',
    externallyMonitored: false,
    probeKeys: [],
  });
});

describe('reconcileBreakGlass', () => {
  it('does nothing when breakglass.json is absent', async () => {
    fake.missing = true;
    expect(await run()).toEqual({ applied: [], quarantined: [], appliedSeq: 0 });
    expect(await StatusIncident.countDocuments()).toBe(0);
  });

  it('does not advance the seq when the envelope fails its schema', async () => {
    const bad: BreakGlassSource = { ...source, readBreakglass: async () => ({ status: 200, body: '{"entries":3}' }) };
    expect((await reconcileBreakGlass({ source: bad, now: NOW, linkHosts: [] })).appliedSeq).toBe(0);
  });

  it('applies a journaled entry as a published break-glass incident and marks its days dirty', async () => {
    const first = entry(1);
    fake.entries = [first];
    const key = journal(first);
    const result = await run();
    expect(result).toMatchObject({ applied: ['bgincide01'], quarantined: [], appliedSeq: 1 });
    const doc = await StatusIncident.findOne({ publicId: 'bgincide01' }).lean();
    expect(doc).toMatchObject({
      published: true,
      source: 'break_glass',
      createdBy: `breakglass:${arn('alice')}`,
      components: [{ componentKey: 'web-app-key', impact: 'degraded' }],
      breakGlass: { journalKeys: [key], actorIds: [arn('alice')] },
    });
    expect(doc?.updates.map(u => u.updateId)).toEqual(['u_update1']);
    const state = await StatusRunState.findById(STATUS_RUN_STATE_ID).lean<{ dirtyDays: string[] }>();
    expect(state?.dirtyDays).toContain('2026-03-10');
  });

  it('applies a follow-up from another operator onto the same incident, deduping updates', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    await run();
    const second = entry(2, {
      status: 'resolved',
      resolvedAt: '2026-03-10T11:58:00Z',
      updateCount: 2,
      latestUpdates: [
        ...first.latestUpdates,
        { ...first.latestUpdates[0], id: 'u_update2', status: 'resolved', body: 'Fixed.' },
      ],
    });
    fake.entries = [first, second];
    journal(second, 'bob');
    expect((await run()).appliedSeq).toBe(2);
    const doc = await StatusIncident.findOne({ publicId: 'bgincide01' }).lean();
    expect(doc?.status).toBe('resolved');
    expect(doc?.updates.map(u => u.updateId)).toEqual(['u_update1', 'u_update2']);
    expect(doc?.breakGlass?.actorIds).toEqual([arn('alice'), arn('bob')]);
    expect(doc?.version).toBe(2);
  });

  it('keeps the stored start when a later follow-up inherits it under a fresh summary', async () => {
    const startedAt = '2026-03-10T11:41:00Z';
    const first = entry(1, { startedAt });
    fake.entries = [first];
    journal(first);
    await run();
    const second = entry(2, { startedAt, updatedAt: '2026-03-10T11:59:30Z', updateCount: 2 });
    fake.entries = [first, second];
    journal(second, 'bob');
    await run();
    const incident = await StatusIncident.findOne({ publicId: 'bgincide01' }).lean();
    expect(incident?.startedAt.toISOString()).toBe('2026-03-10T11:41:00.000Z');
  });

  it('is idempotent when the applied seq did not advance after a write', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    await run();
    await StatusRunState.updateOne({ _id: STATUS_RUN_STATE_ID }, { $set: { breakglassAppliedSeq: 0 } });
    expect(await run()).toMatchObject({ applied: ['bgincide01'], quarantined: [], appliedSeq: 1 });
    const doc = await StatusIncident.findOne({ publicId: 'bgincide01' }).lean();
    expect(doc?.version).toBe(1);
    expect(doc?.updates).toHaveLength(1);
  });

  it('never lowers the applied seq and skips entries at or below it', async () => {
    await run();
    await StatusRunState.updateOne({ _id: STATUS_RUN_STATE_ID }, { $set: { breakglassAppliedSeq: 5 } });
    const old = entry(3);
    fake.entries = [old];
    journal(old);
    expect(await run()).toEqual({ applied: [], quarantined: [], appliedSeq: 5 });
    expect(await appliedSeq()).toBe(5);
  });

  it('quarantines each refused entry with its reason and still advances past it', async () => {
    const noJournal = entry(1, { id: 'bgnojour01' });
    const edited = entry(2, { id: 'bgedited01' });
    journal(edited);
    const tampered = { ...edited, title: 'Everything is down' };
    const forged = entry(3, { id: 'bgforged01' });
    journal(forged, 'mallory', { actorId: arn('alice') });
    const policy = entry(4, { id: 'bgpolicy01', title: 'Chat is down\nfor everyone' });
    journal(policy);
    const unclampable = entry(5, { id: 'bgclamp001', updatedAt: 'not a date' });
    journal(unclampable);
    const broken = { writtenSeq: 6, nonsense: true };
    fake.entries = [noJournal, tampered, forged, policy, unclampable, broken];

    const result = await run();
    expect(result.applied).toEqual([]);
    expect(result.quarantined.map(q => [q.writtenSeq, q.reason]).sort()).toEqual([
      [1, 'no_journal'],
      [2, 'hash_mismatch'],
      [3, 'hash_mismatch'],
      [4, 'text_policy'],
      [5, 'schema'],
      [6, 'schema'],
    ]);
    expect(result.quarantined.find(q => q.writtenSeq === 2)?.entryHash).toBe(breakGlassEntryHash(tampered));
    expect(result.appliedSeq).toBe(6);
    expect(await StatusIncident.countDocuments()).toBe(0);
    const rows = await StatusBreakGlassQuarantine.find({}, { _id: 0, writtenSeq: 1, reason: 1 }).sort({
      writtenSeq: 1,
    });
    expect(rows.map(row => [row.writtenSeq, row.reason])).toEqual(
      result.quarantined.map(q => [q.writtenSeq, q.reason]).sort()
    );
    await run();
    expect(await StatusBreakGlassQuarantine.countDocuments()).toBe(6);
  });

  it('quarantines a reused nonce', async () => {
    const first = entry(1);
    journal(first);
    const copy = { ...first, id: 'bgduplic01', writtenSeq: 2 };
    fake.entries = [first, copy];
    const result = await run();
    expect(result.applied).toEqual(['bgincide01']);
    expect(result.quarantined.map(q => q.reason)).toEqual(['hash_mismatch']);
  });

  it('refuses to touch an admin-authored or retracted incident', async () => {
    await StatusIncident.create({
      publicId: 'bgincide01',
      kind: 'incident',
      published: true,
      source: 'admin',
      title: 'Admin incident',
      status: 'investigating',
      impact: 'minor',
      startedAt: NOW,
      updates: [],
      createdBy: 'admin',
    });
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    const result = await run();
    expect(result.quarantined.map(q => q.reason)).toEqual(['protected_target']);
    expect((await StatusIncident.findOne({ publicId: 'bgincide01' }).lean())?.title).toBe('Admin incident');
  });

  it('quarantines an external override, which no journal backs, instead of silencing the probe', async () => {
    fake.externalOverride = { writtenSeq: 1, ignoreUntil: '2026-03-11T00:00:00Z' };
    const result = await run();
    expect(result.appliedSeq).toBe(1);
    expect(result.quarantined.map(q => q.reason)).toEqual(['no_journal']);
    const state = await StatusRunState.findById(STATUS_RUN_STATE_ID).lean<{ externalIgnoredUntil?: Date | null }>();
    expect(state?.externalIgnoredUntil ?? null).toBeNull();
  });

  it('keeps a start back to the outage the published summary shows, as the CLI and the page do', async () => {
    const outageAt = new Date('2026-03-10T11:00:00Z');
    fake.summary = JSON.stringify(
      projectPublicSnapshot(projectionInput({ now: outageAt, probesAsOf: outageAt })).summary
    );
    const first = entry(1, { startedAt: '2026-03-10T11:00:00Z' });
    fake.entries = [first];
    journal(first);
    expect((await run()).applied).toEqual(['bgincide01']);
    const incident = await StatusIncident.findOne({ publicId: 'bgincide01' }).lean();
    expect(incident?.startedAt.toISOString()).toBe('2026-03-10T11:00:00.000Z');
  });

  it('refuses a journal whose writer is in another account', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first, 'alice', { actorId: `${ARN}:iam::${'1'.repeat(12)}:user/alice` });
    expect((await run()).quarantined.map(q => q.reason)).toEqual(['hash_mismatch']);
  });

  it('ignores an object another operator drops under their own prefix with the same nonce', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    journal(entry(1, { title: 'Forged' }), 'mallory', { actorId: arn('alice') });
    fake.journal.set(journalKey('bob', new Date(AT), first.journalNonce), '{"junk":true}');
    const result = await run();
    expect(result.quarantined).toEqual([]);
    expect(result.applied).toEqual(['bgincide01']);
  });

  it('quarantines a journal body that is not a journal record without failing the pass', async () => {
    const first = entry(1);
    const second = entry(2, { id: 'bgnoentr01' });
    fake.entries = [first, second];
    fake.journal.set(journalKey('alice', new Date(AT), first.journalNonce), 'null');
    fake.journal.set(
      journalKey('alice', new Date(AT), second.journalNonce),
      JSON.stringify({ entryHash: breakGlassEntryHash(second), actorId: arn('alice') })
    );
    const result = await run();
    expect(result.quarantined.map(q => q.reason)).toEqual(['hash_mismatch', 'hash_mismatch']);
    expect(result.appliedSeq).toBe(2);
  });

  it('quarantines an entry naming a component that does not exist', async () => {
    const first = entry(1, { components: [{ slug: 'no-such-component', impact: 'degraded' }] });
    fake.entries = [first];
    journal(first);
    const result = await run();
    expect(result.quarantined.map(q => q.reason)).toEqual(['schema']);
    expect(await StatusIncident.countDocuments()).toBe(0);
  });

  it('refuses to touch a retracted break-glass incident', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    await run();
    await StatusIncident.updateOne(
      { publicId: 'bgincide01' },
      { $set: { retracted: { at: NOW, by: 'admin', reason: 'posted in error' } } }
    );
    const second = entry(2, { status: 'resolved', resolvedAt: '2026-03-10T11:58:00Z' });
    fake.entries = [first, second];
    journal(second, 'bob');
    const result = await run();
    expect(result.quarantined.map(q => q.reason)).toEqual(['protected_target']);
    expect((await StatusIncident.findOne({ publicId: 'bgincide01' }).lean())?.status).toBe('investigating');
  });

  it('quarantines an update that would pass the per-incident update cap', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    await run();
    await StatusIncident.updateOne(
      { publicId: 'bgincide01' },
      {
        $set: {
          updates: Array.from({ length: MAX_INCIDENT_UPDATES }, (_, index) => ({
            updateId: `u_old${index}`,
            at: NOW,
            status: 'investigating',
            body: 'Looking into it.',
            authorId: 'breakglass:old',
            editHistory: [],
          })),
        },
      }
    );
    const second = entry(2);
    fake.entries = [first, second];
    journal(second, 'bob');
    const result = await run();
    expect(result.quarantined.map(q => q.reason)).toEqual(['schema']);
    expect((await StatusIncident.findOne({ publicId: 'bgincide01' }).lean())?.updates).toHaveLength(
      MAX_INCIDENT_UPDATES
    );
  });

  describe('when an admin write lands during the apply', () => {
    afterEach(() => vi.restoreAllMocks());

    it('throws and leaves the applied seq where it was', async () => {
      const first = entry(1);
      fake.entries = [first];
      journal(first);
      await run();
      const second = entry(2, { status: 'resolved', resolvedAt: '2026-03-10T11:58:00Z' });
      fake.entries = [first, second];
      journal(second, 'bob');
      vi.spyOn(StatusIncident, 'findOneAndUpdate').mockReturnValueOnce({ lean: async () => null } as never);
      await expect(run()).rejects.toThrow('Break-glass incident changed during reconcile');
      expect(await appliedSeq()).toBe(1);
    });
  });

  it('marks the incident days dirty again when a re-run finds the entry already applied', async () => {
    const first = entry(1);
    fake.entries = [first];
    journal(first);
    await run();
    await StatusRunState.updateOne({ _id: STATUS_RUN_STATE_ID }, { $set: { breakglassAppliedSeq: 0, dirtyDays: [] } });
    await run();
    const state = await StatusRunState.findById(STATUS_RUN_STATE_ID).lean<{ dirtyDays: string[] }>();
    expect(state?.dirtyDays).toContain('2026-03-10');
  });

  describe('maintenance', () => {
    const window = { scheduledStartAt: '2026-03-10T14:00:00Z', scheduledEndAt: '2026-03-10T15:00:00Z' };
    const scheduled = (seq = 1, overrides: Partial<PublicBreakglassEntry> = {}) =>
      entry(seq, {
        id: 'bgmainte01',
        kind: 'maintenance',
        status: 'scheduled',
        impact: 'none',
        ...window,
        ...overrides,
      });

    it('applies a scheduled window, then completes it early on a follow-up', async () => {
      const first = scheduled();
      fake.entries = [first];
      journal(first);
      await run();
      const created = await StatusIncident.findOne({ publicId: 'bgmainte01' }).lean();
      expect(created).toMatchObject({ kind: 'maintenance', status: 'scheduled', source: 'break_glass' });
      expect(created?.scheduledStartAt?.toISOString()).toBe('2026-03-10T14:00:00.000Z');
      expect(created?.scheduledEndAt?.toISOString()).toBe('2026-03-10T15:00:00.000Z');
      expect(created?.completedEarlyAt ?? null).toBeNull();

      const second = scheduled(2, {
        status: 'completed',
        completedEarlyAt: '2026-03-10T11:55:30Z',
        updateCount: 2,
      });
      fake.entries = [first, second];
      journal(second, 'bob');
      expect((await run()).applied).toEqual(['bgmainte01']);
      const done = await StatusIncident.findOne({ publicId: 'bgmainte01' }).lean();
      expect(done).toMatchObject({ status: 'completed', version: 2 });
      expect(done?.completedEarlyAt?.toISOString()).toBe('2026-03-10T11:55:30.000Z');
      expect(done?.scheduledEndAt?.toISOString()).toBe('2026-03-10T15:00:00.000Z');
    });

    it('unsets the window and early completion when a follow-up clears them', async () => {
      const first = scheduled();
      fake.entries = [first];
      journal(first);
      await run();
      const second = scheduled(2, {
        status: 'cancelled',
        scheduledStartAt: null,
        scheduledEndAt: null,
        completedEarlyAt: null,
        updateCount: 2,
      });
      fake.entries = [first, second];
      journal(second, 'bob');
      await run();
      const doc = await StatusIncident.findOne({ publicId: 'bgmainte01' }).lean();
      expect(doc?.status).toBe('cancelled');
      expect(doc?.scheduledStartAt ?? null).toBeNull();
      expect(doc?.scheduledEndAt ?? null).toBeNull();
    });
  });
});
