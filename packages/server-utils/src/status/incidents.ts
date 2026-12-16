import { randomBytes } from 'node:crypto';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/common';
import {
  MAX_INCIDENT_UPDATES,
  overallImpactFromComponents,
  type ComponentImpact,
  type IncidentClassification,
  type IncidentKind,
  type IncidentStatus,
  type OverallImpact,
  type StatusIncidentDoc,
  type StatusIncidentUpdateDoc,
} from '@bike4mind/common/status';
import { StatusIncident, StatusRunState, STATUS_RUN_STATE_ID } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import type { UpdateQuery } from 'mongoose';
import { daysTouchedByIncidentChange } from './dirtyDays';
import { acquirePublishLeaseWithWait, ensureRunState, newLeaseOwner, releaseLease } from './leases';
import { publishSnapshotInLease, type PublishRuntime } from './snapshot';

export const SYSTEM_AUTHOR_ID = 'system';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Ten random base32 characters: no prefix and no time component. */
export function mintPublicIncidentId(): string {
  const bytes = randomBytes(10);
  return Array.from(bytes, byte => BASE32[byte % 32]).join('');
}

export function mintUpdateId(): string {
  return `u_${randomBytes(9).toString('base64url')}`;
}

export type PublishNowResult = { published: true } | { published: false; error: 'busy' | 'failed' };

export interface PublishNowDeps {
  runtime?: PublishRuntime;
  ownerId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
}

/**
 * Publishes everything under the publish lease only: no probes run, and probesAsOf is carried
 * forward unchanged. Waits briefly for a concurrent publish; a timeout answers busy and the next tick publishes.
 */
export async function publishNow(deps: PublishNowDeps = {}): Promise<PublishNowResult> {
  const runtime = deps.runtime ?? (await (await import('./environment')).createStatusEnvironment().publishRuntime());
  await ensureRunState();
  const owner = (deps.ownerId ?? newLeaseOwner)();
  const lease = await acquirePublishLeaseWithWait(owner, {
    clock: runtime.clock,
    sleep: deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    waitMs: deps.waitMs,
    pollMs: deps.pollMs,
  });
  if (!lease) return { published: false, error: 'busy' };
  try {
    await publishSnapshotInLease(runtime, { full: true });
    return { published: true };
  } catch (error) {
    Logger.warn('[status] publishNow failed', { errorClass: error instanceof Error ? error.name : 'UnknownError' });
    return { published: false, error: 'failed' };
  } finally {
    await releaseLease('publishLease', owner).catch(() => false);
  }
}

export const CORRECTION_WINDOW_MS = 15 * 60 * 1000;
export const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;
const POSTMORTEM_DUE_BUSINESS_DAYS = 5;
const MAX_NOTE_LENGTH = 4_000;

export interface IncidentChange {
  before: StatusIncidentDoc;
  after: StatusIncidentDoc;
}

export interface IncidentComponentInput {
  componentKey: string;
  impact: ComponentImpact;
}

const OPEN_INCIDENT_STATUSES: readonly IncidentStatus[] = ['investigating', 'identified', 'monitoring'];
const TERMINAL_STATUSES: readonly IncidentStatus[] = ['resolved', 'completed', 'cancelled'];

export async function findIncident(publicId: string): Promise<StatusIncidentDoc | null> {
  return StatusIncident.findOne({ publicId }).lean<StatusIncidentDoc>();
}

async function loadIncident(publicId: string, version: number | null): Promise<StatusIncidentDoc> {
  const doc = await findIncident(publicId);
  if (!doc) throw new NotFoundError('Incident not found');
  if (version !== null && doc.version !== version) throw staleVersion(doc);
  return doc;
}

const staleVersion = (current: StatusIncidentDoc) =>
  new ConflictError('The incident changed since it was loaded', { current });

/** Applies `update` only to the version the caller read; a concurrent writer answers 409 with the current document. */
async function writeGuarded(
  before: StatusIncidentDoc,
  update: UpdateQuery<StatusIncidentDoc>
): Promise<IncidentChange> {
  const after = await StatusIncident.findOneAndUpdate(
    { publicId: before.publicId, version: before.version },
    { ...update, $inc: { version: 1 } },
    { returnDocument: 'after', runValidators: true }
  ).lean<StatusIncidentDoc>();
  if (after) return { before, after };
  throw staleVersion((await findIncident(before.publicId)) ?? before);
}

function assertNotRetracted(doc: StatusIncidentDoc): void {
  if (doc.retracted) throw new BadRequestError('This incident was retracted');
}

/** An update that leaves the incident open keeps the last slot free, so it can always be closed. */
function assertRoomForUpdate(doc: StatusIncidentDoc, closes: boolean): void {
  if (doc.updates.length + (closes ? 1 : 2) > MAX_INCIDENT_UPDATES) {
    throw new BadRequestError(`An incident holds at most ${MAX_INCIDENT_UPDATES} updates`);
  }
}

function assertPublishedOpen(doc: StatusIncidentDoc, closes = false): void {
  assertNotRetracted(doc);
  if (!doc.published) throw new BadRequestError('Draft incidents change through the incident edit route');
  if (TERMINAL_STATUSES.includes(doc.status)) throw new BadRequestError('This incident is closed');
  assertRoomForUpdate(doc, closes);
}

function newUpdate(
  status: IncidentStatus,
  body: string,
  authorId: string,
  now: Date,
  extra: Partial<StatusIncidentUpdateDoc> = {}
): StatusIncidentUpdateDoc {
  return { updateId: mintUpdateId(), at: now, status, body, authorId, editHistory: [], ...extra };
}

function componentDiff(from: readonly IncidentComponentInput[], to: readonly IncidentComponentInput[]) {
  const before = new Map(from.map(c => [c.componentKey, c.impact]));
  const after = new Map(to.map(c => [c.componentKey, c.impact]));
  const changes: NonNullable<StatusIncidentUpdateDoc['componentChanges']> = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const prior = before.get(key) ?? null;
    const next = after.get(key) ?? null;
    if (prior !== next) changes.push({ componentKey: key, from: prior, to: next });
  }
  return changes;
}

function assertUniqueComponents(components: readonly IncidentComponentInput[]): void {
  if (new Set(components.map(c => c.componentKey)).size !== components.length) {
    throw new BadRequestError('A component can be listed once');
  }
}

export function addBusinessDays(from: Date, days: number): Date {
  const result = new Date(from);
  let remaining = days;
  while (remaining > 0) {
    result.setUTCDate(result.getUTCDate() + 1);
    const weekday = result.getUTCDay();
    if (weekday !== 0 && weekday !== 6) remaining -= 1;
  }
  return result;
}

export interface NewIncidentInput {
  kind: IncidentKind;
  title: string;
  classification: IncidentClassification;
  body: string;
  status?: Extract<IncidentStatus, 'investigating' | 'identified' | 'monitoring'>;
  impact?: OverallImpact;
  components: IncidentComponentInput[];
  scheduledStartAt?: Date;
  scheduledEndAt?: Date;
  plannedMessages?: { start?: string; end?: string };
  authorId: string;
  now: Date;
}

export async function uniquePublicId(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = mintPublicIncidentId();
    if (!(await StatusIncident.exists({ publicId: id }))) return id;
  }
  throw new Error('Could not mint an unused incident id');
}

/** A new incident is always a draft; nothing public changes until it is published. */
export async function createIncident(input: NewIncidentInput): Promise<StatusIncidentDoc> {
  assertUniqueComponents(input.components);
  const maintenance = input.kind === 'maintenance';
  if (maintenance && (!input.scheduledStartAt || !input.scheduledEndAt)) {
    throw new BadRequestError('A maintenance needs a start and an end');
  }
  if (!maintenance && (input.scheduledStartAt || input.scheduledEndAt || input.plannedMessages)) {
    throw new BadRequestError('Only a maintenance carries a schedule');
  }
  if (maintenance && input.scheduledStartAt! >= input.scheduledEndAt!) {
    throw new BadRequestError('The maintenance must end after it starts');
  }
  const status: IncidentStatus = maintenance ? 'scheduled' : (input.status ?? 'investigating');
  const impact = maintenance
    ? 'none'
    : (input.impact ?? overallImpactFromComponents(input.components.map(c => c.impact)));
  const created = await StatusIncident.create({
    publicId: await uniquePublicId(),
    kind: input.kind,
    published: false,
    source: 'admin',
    classification: input.classification,
    title: input.title,
    status,
    impact,
    components: input.components,
    startedAt: maintenance ? input.scheduledStartAt : input.now,
    ...(maintenance
      ? {
          scheduledStartAt: input.scheduledStartAt,
          scheduledEndAt: input.scheduledEndAt,
          ...(input.plannedMessages ? { plannedMessages: input.plannedMessages } : {}),
        }
      : { detectedAt: input.now }),
    updates: [newUpdate(status, input.body, input.authorId, input.now)],
    version: 1,
    createdBy: input.authorId,
  });
  return created.toObject() as unknown as StatusIncidentDoc;
}

export interface DraftPatch {
  title?: string;
  impact?: OverallImpact;
  components?: IncidentComponentInput[];
  body?: string;
  status?: Extract<IncidentStatus, 'investigating' | 'identified' | 'monitoring'>;
  scheduledStartAt?: Date;
  scheduledEndAt?: Date;
  plannedMessages?: { start?: string; end?: string };
  classification?: IncidentClassification;
}

/** Edits an unpublished incident in place; its first update is the draft's body. */
export async function updateDraft(publicId: string, version: number, patch: DraftPatch): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  if (doc.published) throw new BadRequestError('A published incident changes through updates');
  const maintenance = doc.kind === 'maintenance';
  if (!maintenance && (patch.scheduledStartAt || patch.scheduledEndAt || patch.plannedMessages)) {
    throw new BadRequestError('Only a maintenance carries a schedule');
  }
  if (maintenance && (patch.impact || patch.status)) {
    throw new BadRequestError('A maintenance has no impact or incident status');
  }
  if (patch.components) assertUniqueComponents(patch.components);
  const start = patch.scheduledStartAt ?? doc.scheduledStartAt;
  const end = patch.scheduledEndAt ?? doc.scheduledEndAt;
  if (maintenance && start && end && start >= end)
    throw new BadRequestError('The maintenance must end after it starts');

  const set: Record<string, unknown> = {};
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.classification !== undefined) set.classification = patch.classification;
  if (patch.components) {
    set.components = patch.components;
    if (!maintenance && patch.impact === undefined) {
      set.impact = overallImpactFromComponents(patch.components.map(c => c.impact));
    }
  }
  if (patch.impact !== undefined) set.impact = patch.impact;
  if (patch.status !== undefined) {
    set.status = patch.status;
    set['updates.0.status'] = patch.status;
  }
  if (patch.body !== undefined) set['updates.0.body'] = patch.body;
  if (maintenance && patch.scheduledStartAt) {
    set.scheduledStartAt = patch.scheduledStartAt;
    set.startedAt = patch.scheduledStartAt;
  }
  if (patch.scheduledEndAt) set.scheduledEndAt = patch.scheduledEndAt;
  for (const key of ['start', 'end'] as const) {
    if (patch.plannedMessages?.[key] !== undefined) set[`plannedMessages.${key}`] = patch.plannedMessages[key];
  }
  return writeGuarded(doc, { $set: set });
}

export async function setClassification(
  publicId: string,
  version: number,
  classification: IncidentClassification
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  if (doc.classification === classification) throw new BadRequestError('The incident already has this classification');
  return writeGuarded(doc, { $set: { classification } });
}

export async function publishIncident(publicId: string, version: number, now: Date): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  if (doc.published) throw new BadRequestError('The incident is already published');
  if (doc.updates.length === 0) throw new BadRequestError('Add an update before publishing');
  return writeGuarded(doc, {
    $set: { published: true, firstPublishedAt: now, ...(doc.kind === 'maintenance' ? { announcedAt: now } : {}) },
  });
}

export interface NewUpdateInput {
  status: IncidentStatus;
  body: string;
  impact?: OverallImpact;
  components?: IncidentComponentInput[];
  scheduledEndAt?: Date;
}

/** Appends a public update; an optional impact, component list or extended end applies in the same write. */
export async function postUpdate(
  publicId: string,
  version: number,
  input: NewUpdateInput,
  authorId: string,
  now: Date
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertPublishedOpen(doc);
  const maintenance = doc.kind === 'maintenance';
  const allowed: readonly IncidentStatus[] = maintenance ? ['scheduled'] : OPEN_INCIDENT_STATUSES;
  if (!allowed.includes(input.status)) {
    throw new BadRequestError(
      maintenance ? 'A maintenance update keeps the scheduled status' : 'Use resolve to close an incident'
    );
  }
  if (maintenance && (input.impact || input.components)) {
    throw new BadRequestError('A maintenance has no impact to change');
  }
  if (!maintenance && input.scheduledEndAt) throw new BadRequestError('Only a maintenance has a window to extend');
  if (input.components) assertUniqueComponents(input.components);
  if (input.scheduledEndAt && (!doc.scheduledEndAt || input.scheduledEndAt <= doc.scheduledEndAt)) {
    throw new BadRequestError('The new end must be later than the current end');
  }

  const set: Record<string, unknown> = { status: input.status };
  const extra: Partial<StatusIncidentUpdateDoc> = {};
  let impact = doc.impact;
  if (input.components) {
    set.components = input.components;
    const changes = componentDiff(doc.components, input.components);
    if (changes.length > 0) extra.componentChanges = changes;
    if (input.impact === undefined) impact = overallImpactFromComponents(input.components.map(c => c.impact));
  }
  if (input.impact !== undefined) impact = input.impact;
  if (impact !== doc.impact) {
    set.impact = impact;
    extra.impactChange = { from: doc.impact, to: impact };
  }
  if (input.scheduledEndAt) set.scheduledEndAt = input.scheduledEndAt;
  return writeGuarded(doc, {
    $set: set,
    $push: { updates: newUpdate(input.status, input.body, authorId, now, extra) },
  });
}

/** Rewrites an update's text within the correction window; the earlier text stays in the admin-only edit history. */
export async function correctUpdate(
  publicId: string,
  version: number,
  updateId: string,
  body: string,
  editorId: string,
  now: Date
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  if (!doc.published) throw new BadRequestError('Draft incidents change through the incident edit route');
  const target = doc.updates.find(update => update.updateId === updateId);
  if (!target) throw new NotFoundError('Update not found');
  if (now.getTime() - target.at.getTime() > CORRECTION_WINDOW_MS) {
    throw new BadRequestError('An update can be corrected for 15 minutes after it is posted');
  }
  if (target.body === body) throw new BadRequestError('The update text is unchanged');
  const after = await StatusIncident.findOneAndUpdate(
    { publicId, version: doc.version },
    {
      $set: { 'updates.$[u].body': body, 'updates.$[u].editedAt': now },
      $push: { 'updates.$[u].editHistory': { at: now, editorId, body: target.body } },
      $inc: { version: 1 },
    },
    { returnDocument: 'after', runValidators: true, arrayFilters: [{ 'u.updateId': updateId }] }
  ).lean<StatusIncidentDoc>();
  if (after) return { before: doc, after };
  throw staleVersion((await findIncident(publicId)) ?? doc);
}

export interface ResolveInput {
  body: string;
  /** A maintenance closes as completed (early) or cancelled; an incident always resolves. */
  outcome?: 'completed' | 'cancelled';
}

export async function resolveIncident(
  publicId: string,
  version: number,
  input: ResolveInput,
  authorId: string,
  now: Date
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertPublishedOpen(doc, true);
  const maintenance = doc.kind === 'maintenance';
  if (!maintenance && input.outcome) throw new BadRequestError('Only a maintenance has an outcome');
  const status: IncidentStatus = maintenance ? (input.outcome ?? 'completed') : 'resolved';
  if (status === 'completed' && doc.scheduledStartAt && now < doc.scheduledStartAt) {
    throw new BadRequestError('A maintenance that has not started can only be cancelled');
  }
  const set: Record<string, unknown> = { status };
  if (!maintenance) {
    set.resolvedAt = now;
    if (doc.impact === 'major' || doc.impact === 'critical') {
      set.postmortemDueAt = addBusinessDays(now, POSTMORTEM_DUE_BUSINESS_DAYS);
    }
  } else if (status === 'cancelled') {
    set.cancelledAt = now;
  } else if (doc.scheduledEndAt && now < doc.scheduledEndAt) {
    set.completedEarlyAt = now;
  }
  return writeGuarded(doc, { $set: set, $push: { updates: newUpdate(status, input.body, authorId, now) } });
}

export interface ReopenInput {
  body: string;
  status?: Extract<IncidentStatus, 'investigating' | 'identified' | 'monitoring'>;
}

export async function reopenIncident(
  publicId: string,
  version: number,
  input: ReopenInput,
  authorId: string,
  now: Date
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  if (doc.kind !== 'incident' || doc.status !== 'resolved' || !doc.resolvedAt) {
    throw new BadRequestError('Only a resolved incident can be reopened');
  }
  if (now.getTime() - doc.resolvedAt.getTime() > REOPEN_WINDOW_MS) {
    throw new BadRequestError('An incident can be reopened within 24 hours of its resolution');
  }
  assertRoomForUpdate(doc, false);
  const status = input.status ?? 'investigating';
  return writeGuarded(doc, {
    $set: { status },
    $unset: { resolvedAt: '', postmortemDueAt: '' },
    $push: { updates: newUpdate(status, input.body, authorId, now) },
  });
}

/** Admin-only text; it never reaches a public file, so it needs no version and cannot conflict. */
export async function addInternalNote(
  publicId: string,
  body: string,
  authorId: string,
  now: Date
): Promise<StatusIncidentDoc> {
  if (body.length > MAX_NOTE_LENGTH) throw new BadRequestError(`A note is at most ${MAX_NOTE_LENGTH} characters`);
  const after = await StatusIncident.findOneAndUpdate(
    { publicId },
    { $push: { internalNotes: { at: now, authorId, body } } },
    { returnDocument: 'after', runValidators: true }
  ).lean<StatusIncidentDoc>();
  if (!after) throw new NotFoundError('Incident not found');
  return after;
}

export interface PostmortemInput {
  url?: string;
  body?: string;
}

export async function attachPostmortem(
  publicId: string,
  version: number,
  input: PostmortemInput,
  now: Date
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  if (!doc.published || !TERMINAL_STATUSES.includes(doc.status)) {
    throw new BadRequestError('A postmortem attaches after the incident is resolved');
  }
  if (!input.url && !input.body) throw new BadRequestError('A postmortem needs a link or a body');
  return writeGuarded(doc, {
    $set: {
      postmortem: {
        ...(input.url ? { url: input.url } : {}),
        ...(input.body ? { body: input.body } : {}),
        publishedAt: now,
      },
    },
  });
}

/** Removes the incident from every future public file; the record stays for the admin tier. */
export async function retractIncident(
  publicId: string,
  version: number,
  by: string,
  reason: string,
  now: Date
): Promise<IncidentChange> {
  const doc = await loadIncident(publicId, version);
  assertNotRetracted(doc);
  return writeGuarded(doc, { $set: { retracted: { at: now, by, reason } } });
}

/** Marks the rollup days a published incident's change can move, so the next tick recomputes them. */
export async function markIncidentDaysDirty(change: IncidentChange, now: Date): Promise<void> {
  if (!change.before.published && !change.after.published) return;
  const days = daysTouchedByIncidentChange(change.before, change.after, now);
  if (days.length === 0) return;
  await markDaysDirty(days);
}

export async function markDaysDirty(days: readonly string[]): Promise<void> {
  if (days.length === 0) return;
  await ensureRunState();
  await StatusRunState.updateOne(
    { _id: STATUS_RUN_STATE_ID },
    { $addToSet: { dirtyDays: { $each: [...days] } } },
    { runValidators: true }
  );
}
