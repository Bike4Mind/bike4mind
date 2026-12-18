import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { ConflictError } from '@bike4mind/common';
import { MAX_INCIDENT_UPDATES } from '@bike4mind/common/status';
import {
  StatusComponent,
  StatusIncident,
  StatusRunState,
  StatusSnapshot,
  STATUS_RUN_STATE_ID,
} from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import {
  addInternalNote,
  attachPostmortem,
  correctUpdate,
  createIncident,
  findIncident,
  mintUpdateId,
  markIncidentDaysDirty,
  postUpdate,
  publishIncident,
  publishNow,
  reopenIncident,
  resolveIncident,
  retractIncident,
  setClassification,
  updateDraft,
} from './incidents';
import { createMongoPublisher } from './publish/mongoPublisher';
import type { StatusPublisher } from './publish/types';

vi.mock('../utils/config', () => ({ Config: { STAGE: 'test' } }));
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const T0 = new Date('2026-03-10T12:00:00Z');
let now = T0;
const clock = () => now;
const advance = (ms: number) => {
  now = new Date(now.getTime() + ms);
};

const PAGE = {
  title: 'Status',
  appUrl: 'https://app.example.com',
  statusPageUrl: 'https://status.example.com',
  linkHosts: [],
  supportEmail: null,
};
const runtime = (publishers: StatusPublisher[] = [createMongoPublisher()]) => ({
  clock,
  publishers,
  page: PAGE,
  probes: [],
});
const publish = (publishers?: StatusPublisher[]) =>
  publishNow({ runtime: runtime(publishers), sleep: async () => undefined });

interface Summary {
  activeIncidents: { id: string; status: string; impact: string; updates: { body: string }[] }[];
  components: { slug: string; state: string }[];
}
const summary = async () => {
  const doc = await StatusSnapshot.findOne({ key: 'summary.json' }).lean();
  return doc ? (JSON.parse(doc.body) as Summary) : null;
};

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
  now = T0;
  await Promise.all([
    StatusComponent.deleteMany({}),
    StatusIncident.deleteMany({}),
    StatusRunState.deleteMany({}),
    StatusSnapshot.deleteMany({}),
  ]);
  await StatusComponent.create({
    key: 'web-app',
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

const draft = (overrides: Partial<Parameters<typeof createIncident>[0]> = {}) =>
  createIncident({
    kind: 'incident',
    title: 'Investigating web app issues',
    classification: 'standard',
    body: 'We are looking into it.',
    components: [{ componentKey: 'web-app', impact: 'degraded' }],
    authorId: 'admin-1',
    now,
    ...overrides,
  });

describe('incident write paths against a real database', () => {
  it('keeps the stored snapshot in step with each write once publishNow has run', async () => {
    const created = await draft();
    expect(created).toMatchObject({ published: false, version: 1, impact: 'minor', source: 'admin' });
    expect(await publish()).toEqual({ published: true });
    expect((await summary())?.activeIncidents).toEqual([]);

    const published = await publishIncident(created.publicId, 1, now);
    expect(published.after).toMatchObject({ published: true, version: 2, firstPublishedAt: T0 });
    expect(await publish()).toEqual({ published: true });
    expect((await summary())?.activeIncidents.map(i => i.id)).toEqual([created.publicId]);

    advance(60_000);
    const updated = await postUpdate(
      created.publicId,
      2,
      {
        status: 'identified',
        body: 'We found the cause.',
        impact: 'major',
        components: [{ componentKey: 'web-app', impact: 'partial_outage' }],
      },
      'admin-1',
      now
    );
    expect(updated.after.updates.at(-1)).toMatchObject({
      status: 'identified',
      impactChange: { from: 'minor', to: 'major' },
      componentChanges: [{ componentKey: 'web-app', from: 'degraded', to: 'partial_outage' }],
    });
    expect(await publish()).toEqual({ published: true });
    const afterUpdate = await summary();
    expect(afterUpdate?.activeIncidents[0]).toMatchObject({ status: 'identified', impact: 'major' });
    expect(afterUpdate?.components.find(c => c.slug === 'web-app')?.state).toBe('partial_outage');

    advance(60_000);
    const resolved = await resolveIncident(created.publicId, 3, { body: 'All clear.' }, 'admin-1', now);
    expect(resolved.after).toMatchObject({ status: 'resolved', resolvedAt: now });
    expect(resolved.after.postmortemDueAt).toBeInstanceOf(Date);
    expect(await publish()).toEqual({ published: true });
    expect((await summary())?.activeIncidents).toEqual([]);
  });

  it('answers a stale version with a 409 carrying the current document', async () => {
    const created = await draft();
    await updateDraft(created.publicId, 1, { title: 'Investigating login issues' });
    const error = await updateDraft(created.publicId, 1, { title: 'Another title' }).catch(e => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.statusCode).toBe(409);
    expect(error.additionalInfo.current).toMatchObject({ title: 'Investigating login issues', version: 2 });
  });

  it('lets exactly one of two writers holding the same version win', async () => {
    const created = await draft();
    const results = await Promise.allSettled([
      updateDraft(created.publicId, 1, { title: 'First writer' }),
      updateDraft(created.publicId, 1, { title: 'Second writer' }),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect((await findIncident(created.publicId))?.version).toBe(2);
  });

  it('refuses edits to a published incident through the draft path and updates to a draft', async () => {
    const created = await draft();
    await expect(postUpdate(created.publicId, 1, { status: 'monitoring', body: 'Hi' }, 'a', now)).rejects.toThrow(
      /Draft incidents/
    );
    await publishIncident(created.publicId, 1, now);
    await expect(updateDraft(created.publicId, 2, { title: 'Late edit' })).rejects.toThrow(/updates/);
  });

  it('corrects an update only inside the 15-minute window and keeps the earlier text admin-side', async () => {
    const created = await draft();
    await publishIncident(created.publicId, 1, now);
    const updateId = created.updates[0].updateId;

    advance(10 * 60_000);
    const corrected = await correctUpdate(
      created.publicId,
      2,
      updateId,
      'We are still looking into it.',
      'admin-2',
      now
    );
    expect(corrected.after.updates[0]).toMatchObject({
      body: 'We are still looking into it.',
      editedAt: now,
      editHistory: [{ editorId: 'admin-2', body: 'We are looking into it.' }],
    });

    advance(10 * 60_000);
    await expect(correctUpdate(created.publicId, 3, updateId, 'Too late', 'admin-2', now)).rejects.toThrow(
      /15 minutes/
    );
  });

  it('reopens within 24 hours only, clearing resolvedAt', async () => {
    const created = await draft();
    await publishIncident(created.publicId, 1, now);
    advance(60_000);
    await resolveIncident(created.publicId, 2, { body: 'Fixed.' }, 'admin-1', now);
    advance(60 * 60_000);
    const reopened = await reopenIncident(created.publicId, 3, { body: 'It is back.' }, 'admin-1', now);
    expect(reopened.after.status).toBe('investigating');
    expect(reopened.after.resolvedAt).toBeUndefined();
    expect(reopened.after.postmortemDueAt).toBeUndefined();

    await resolveIncident(created.publicId, 4, { body: 'Fixed again.' }, 'admin-1', now);
    advance(25 * 60 * 60_000);
    await expect(reopenIncident(created.publicId, 5, { body: 'Back again.' }, 'admin-1', now)).rejects.toThrow(
      /24 hours/
    );
  });

  it('completes a maintenance early and cancels another', async () => {
    const start = new Date(T0.getTime() - 60_000);
    const end = new Date(T0.getTime() + 3_600_000);
    const first = await draft({
      kind: 'maintenance',
      scheduledStartAt: start,
      scheduledEndAt: end,
      components: [{ componentKey: 'web-app', impact: 'degraded' }],
    });
    expect(first).toMatchObject({ status: 'scheduled', impact: 'none' });
    await publishIncident(first.publicId, 1, now);
    const completed = await resolveIncident(first.publicId, 2, { body: 'Done early.' }, 'admin-1', now);
    expect(completed.after).toMatchObject({ status: 'completed', completedEarlyAt: now });

    const second = await draft({
      kind: 'maintenance',
      scheduledStartAt: end,
      scheduledEndAt: new Date(end.getTime() + 60_000),
    });
    await publishIncident(second.publicId, 1, now);
    const cancelled = await resolveIncident(second.publicId, 2, { body: 'Cancelled.', outcome: 'cancelled' }, 'a', now);
    expect(cancelled.after).toMatchObject({ status: 'cancelled', cancelledAt: now });
  });

  it('refuses to complete a maintenance before its window starts, and still cancels it', async () => {
    const start = new Date(T0.getTime() + 3_600_000);
    const planned = await draft({
      kind: 'maintenance',
      scheduledStartAt: start,
      scheduledEndAt: new Date(start.getTime() + 60_000),
    });
    await publishIncident(planned.publicId, 1, now);
    await expect(resolveIncident(planned.publicId, 2, { body: 'Done.' }, 'a', now)).rejects.toThrow(
      /can only be cancelled/
    );
    const cancelled = await resolveIncident(planned.publicId, 2, { body: 'Off.', outcome: 'cancelled' }, 'a', now);
    expect(cancelled.after).toMatchObject({ status: 'cancelled', cancelledAt: now });
    expect(cancelled.after.completedEarlyAt).toBeUndefined();
  });

  it('keeps the last update slot free so a full incident can still be resolved', async () => {
    const { publicId } = await draft();
    const published = await publishIncident(publicId, 1, now);
    const filler = Array.from({ length: MAX_INCIDENT_UPDATES - 1 - published.after.updates.length }, () => ({
      updateId: mintUpdateId(),
      at: now,
      status: 'investigating',
      body: 'Still looking.',
      authorId: 'a',
    }));
    await StatusIncident.updateOne({ publicId }, { $push: { updates: { $each: filler } } }, { runValidators: true });
    expect((await findIncident(publicId))?.updates).toHaveLength(MAX_INCIDENT_UPDATES - 1);

    await expect(postUpdate(publicId, 2, { status: 'monitoring', body: 'One more.' }, 'a', now)).rejects.toThrow(
      /at most/
    );
    const resolved = await resolveIncident(publicId, 2, { body: 'Fixed.' }, 'a', now);
    expect(resolved.after.status).toBe('resolved');
    expect(resolved.after.updates).toHaveLength(MAX_INCIDENT_UPDATES);
    await expect(reopenIncident(publicId, 3, { body: 'Back.' }, 'a', now)).rejects.toThrow(/at most/);
  });

  it('keeps internal notes out of the public files and needs no version', async () => {
    const created = await draft();
    await publishIncident(created.publicId, 1, now);
    const noted = await addInternalNote(created.publicId, 'Customer name is not for the page', 'admin-1', now);
    expect(noted.internalNotes).toHaveLength(1);
    expect(noted.version).toBe(2);
    await publish();
    const stored = await StatusSnapshot.find({}).lean();
    expect(stored.some(doc => doc.body.includes('Customer name'))).toBe(false);
  });

  it('removes a retracted incident from the next publish', async () => {
    const created = await draft();
    await publishIncident(created.publicId, 1, now);
    await publish();
    expect((await summary())?.activeIncidents).toHaveLength(1);
    await retractIncident(created.publicId, 2, 'admin-1', 'Posted in error', now);
    await publish();
    expect((await summary())?.activeIncidents).toEqual([]);
  });

  it('attaches a postmortem only after the incident closed, and records classification changes', async () => {
    const created = await draft();
    await publishIncident(created.publicId, 1, now);
    await expect(attachPostmortem(created.publicId, 2, { url: 'https://app.example.com/pm' }, now)).rejects.toThrow(
      /resolved/
    );
    await resolveIncident(created.publicId, 2, { body: 'Fixed.' }, 'admin-1', now);
    const attached = await attachPostmortem(created.publicId, 3, { body: 'What happened.' }, now);
    expect(attached.after.postmortem).toMatchObject({ body: 'What happened.', publishedAt: now });
    const raised = await setClassification(created.publicId, 4, 'security');
    expect(raised.after.classification).toBe('security');
    await expect(setClassification(created.publicId, 5, 'security')).rejects.toThrow(/already/);
  });

  it('marks the rollup days a published change touches, and nothing for a draft', async () => {
    const created = await draft();
    await markIncidentDaysDirty({ before: created, after: created }, now);
    expect(await StatusRunState.findById(STATUS_RUN_STATE_ID).lean()).toBeNull();

    const published = await publishIncident(created.publicId, 1, now);
    await markIncidentDaysDirty(published, now);
    expect((await StatusRunState.findById(STATUS_RUN_STATE_ID).lean())?.dirtyDays).toEqual(['2026-03-10']);
  });

  it('answers published:false when a publisher fails, leaving the write stored', async () => {
    const created = await draft();
    await publishIncident(created.publicId, 1, now);
    const failing: StatusPublisher = {
      name: 'failing',
      publish: async () => {
        throw new Error('bucket unavailable');
      },
    };
    expect(await publish([createMongoPublisher(), failing])).toEqual({ published: false, error: 'failed' });
    expect((await findIncident(created.publicId))?.published).toBe(true);
  });
});
