import type { z } from 'zod';
import { BadRequestError, ConflictError, NotFoundError, type AuditChange } from '@bike4mind/common';
import type { StatusComponentDoc } from '@bike4mind/common/status';
import {
  StatusComponent,
  StatusHistoryCorrection,
  StatusOverride,
  StatusProbeState,
  withTransaction,
  type IStatusOverrideDoc,
  type IStatusProbeStateDoc,
} from '@bike4mind/database';
import { daysTouchedByCorrection } from '@bike4mind/server-utils/status/dirtyDays';
import { markDaysDirty } from '@bike4mind/server-utils/status/incidents';
import { overridesInForce } from '@bike4mind/server-utils/status/snapshot';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import type {
  ComponentOverrideClearSchema,
  ComponentOverrideSchema,
  ComponentPatchSchema,
  HistoryCorrectionSchema,
} from './schemas';
import {
  actorId,
  afterCommit,
  checkPublicText,
  publishAfterWrite,
  requireFound,
  requireStatusStepUp,
  withoutStorageFields,
  type StatusRequest,
} from './shared';

type Input<S extends z.ZodType> = z.output<S>;
type LeanComponent = StatusComponentDoc;

const HISTORY_ROWS = 20;
const PATCH_FIELDS = ['name', 'description', 'order', 'visibility', 'publicSlug', 'hysteresis'] as const;
const MONGO_DUPLICATE_KEY = 11000;

const componentTarget = (doc: Pick<StatusComponentDoc, 'key' | 'name'>) => ({
  kind: 'statusComponent' as const,
  id: doc.key,
  displayName: doc.name,
});

const view = (doc: LeanComponent) => ({ ...withoutStorageFields(doc), version: doc.version ?? 1 });
const overrideView = (doc: IStatusOverrideDoc) => withoutStorageFields(doc);

const probeView = (state: IStatusProbeStateDoc & { _id?: unknown; __v?: unknown }) => ({
  probeKey: state.probeKey,
  state: state.state,
  fails: state.fails,
  degradeds: state.degradeds,
  passes: state.passes,
  lastResultAt: state.lastResultAt,
  lastChangeAt: state.lastChangeAt,
  lastErrorClass: state.lastErrorClass ?? null,
});

async function loadBySlug(publicSlug: string): Promise<StatusComponentDoc> {
  return requireFound(await StatusComponent.findOne({ publicSlug }).lean<StatusComponentDoc>(), 'Component not found');
}

const staleComponent = (current: StatusComponentDoc) =>
  new ConflictError('The component changed since it was loaded', { current: view(current) });

/** Authorization is decided against the version the write is pinned to, so a stale caller gets 409 first. */
async function loadForWrite(publicSlug: string, version: number): Promise<StatusComponentDoc> {
  const doc = await loadBySlug(publicSlug);
  if ((doc.version ?? 1) !== version) throw staleComponent(doc);
  return doc;
}

/** Bumps the version only if nobody wrote since this caller read; a document stored without one counts as 1. */
async function bumpVersion(
  component: StatusComponentDoc,
  update: Record<string, unknown> = {}
): Promise<StatusComponentDoc> {
  const current = component.version ?? 1;
  const after = await StatusComponent.findOneAndUpdate(
    // Retirement does not bump the version, so it is part of the guard for the writes that refuse a retired row.
    {
      key: component.key,
      version: current === 1 ? { $in: [1, null] } : current,
      ...(component.retiredAt ? {} : { retiredAt: { $exists: false } }),
    },
    { ...update, $set: { ...(update.$set as object | undefined), version: current + 1 } },
    { new: true, runValidators: true }
  ).lean<StatusComponentDoc>();
  if (after) return after;
  throw staleComponent(await loadBySlug(component.publicSlug).catch(() => component));
}

export async function listComponents() {
  const now = new Date();
  const [components, states, overrides] = await Promise.all([
    StatusComponent.find({}).sort({ order: 1, key: 1 }).lean<LeanComponent[]>(),
    StatusProbeState.find({}).lean<IStatusProbeStateDoc[]>(),
    overridesInForce(now),
  ]);
  return {
    components: components.map(component => ({
      ...view(component),
      probes: states.filter(state => state.componentKey === component.key).map(probeView),
      overrides: overrides.filter(override => override.componentKey === component.key).map(overrideView),
    })),
  };
}

export async function getComponentDetail(publicSlug: string) {
  const component = await loadBySlug(publicSlug);
  const [states, overrides, corrections] = await Promise.all([
    StatusProbeState.find({ componentKey: component.key }).lean<IStatusProbeStateDoc[]>(),
    StatusOverride.find({ componentKey: component.key }).sort({ from: -1 }).limit(HISTORY_ROWS).lean(),
    StatusHistoryCorrection.find({ componentKey: component.key }).sort({ from: -1 }).limit(HISTORY_ROWS).lean(),
  ]);
  return {
    component: view(component),
    probes: states.map(probeView),
    overrides: overrides.map(withoutStorageFields),
    corrections: corrections.map(withoutStorageFields),
  };
}

export async function patchComponent(
  req: StatusRequest,
  publicSlug: string,
  input: Input<typeof ComponentPatchSchema>
) {
  const before = await loadForWrite(publicSlug, input.version);
  if (before.retiredAt) throw new BadRequestError('A retired component cannot be edited');

  const acknowledged = input.acknowledgedWarnings;
  const classification = 'standard' as const;
  const next: Partial<Record<(typeof PATCH_FIELDS)[number], unknown>> = {};
  const acknowledgedCodes: string[] = [];
  if (input.name !== undefined) {
    const name = checkPublicText('label', input.name, { classification, acknowledged });
    next.name = name.text;
    acknowledgedCodes.push(...name.acknowledged);
  }
  if (input.description !== undefined) {
    if (input.description === '') next.description = undefined;
    else {
      const description = checkPublicText('componentDescription', input.description, { classification, acknowledged });
      next.description = description.text;
      acknowledgedCodes.push(...description.acknowledged);
    }
  }
  for (const field of ['order', 'visibility', 'publicSlug', 'hysteresis'] as const) {
    if (input[field] !== undefined) next[field] = input[field];
  }

  const changes: AuditChange[] = [];
  const set: Record<string, unknown> = {};
  const unset: Record<string, ''> = {};
  for (const field of PATCH_FIELDS) {
    if (!(field in next)) continue;
    const to = next[field];
    if (JSON.stringify(before[field] ?? null) === JSON.stringify(to ?? null)) continue;
    changes.push({ field, before: before[field] ?? null, after: to ?? null });
    if (to === undefined) unset[field] = '';
    else set[field] = to;
  }
  if (changes.length === 0) return { component: view(before) };

  await requireStatusStepUp(req);
  const published = before.visibility !== 'public' && next.visibility === 'public';
  let after: StatusComponentDoc;
  try {
    after = await withTransaction(async () => {
      const written = await bumpVersion(before, {
        ...(Object.keys(set).length > 0 ? { $set: set } : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      });
      await recordAdminActionFromRequest(req, {
        action: published ? 'status.component.published' : 'status.component.edited',
        target: componentTarget(written),
        summary: `${published ? 'Published' : 'Edited'} component ${written.publicSlug}`,
        reason: input.reason,
        changes,
        details: { acknowledgedWarnings: acknowledgedCodes },
      });
      return written;
    });
  } catch (error) {
    if ((error as { code?: number }).code === MONGO_DUPLICATE_KEY) {
      throw new ConflictError('Another component already uses this public slug');
    }
    throw error;
  }
  return { component: view(after), ...(await publishAfterWrite()) };
}

export async function setOverride(
  req: StatusRequest,
  publicSlug: string,
  input: Input<typeof ComponentOverrideSchema>
) {
  const component = await loadForWrite(publicSlug, input.version);
  if (component.retiredAt) throw new BadRequestError('A retired component cannot be overridden');
  await requireStatusStepUp(req);
  const now = new Date();
  const by = actorId(req);
  const { override, updated } = await withTransaction(async () => {
    const bumped = await bumpVersion(component);
    await StatusOverride.updateMany(
      { componentKey: component.key, kind: input.kind, clearedAt: { $exists: false }, to: { $gt: now } },
      { $set: { clearedAt: now, clearedBy: by } },
      { runValidators: true }
    );
    const [created] = await StatusOverride.create([
      {
        componentKey: component.key,
        kind: input.kind,
        ...(input.kind === 'pin' ? { state: input.state } : {}),
        from: now,
        to: new Date(now.getTime() + input.durationMinutes * 60_000),
        reason: input.reason,
        actorId: by,
      },
    ]);
    const stored = created.toObject() as unknown as IStatusOverrideDoc;
    await recordAdminActionFromRequest(req, {
      action: input.kind === 'pin' ? 'status.component.pinned' : 'status.component.suppressed',
      target: componentTarget(component),
      summary: `${input.kind === 'pin' ? `Pinned ${component.publicSlug} to ${input.state}` : `Suppressed ${component.publicSlug}`} for ${input.durationMinutes} minutes`,
      reason: input.reason,
      details: { kind: input.kind, state: input.state, until: stored.to },
    });
    return { override: stored, updated: bumped };
  });
  return { override: overrideView(override), component: view(updated), ...(await publishAfterWrite()) };
}

export async function clearOverride(
  req: StatusRequest,
  publicSlug: string,
  input: Input<typeof ComponentOverrideClearSchema>
) {
  const component = await loadForWrite(publicSlug, input.version);
  await requireStatusStepUp(req);
  const now = new Date();
  const { cleared, updated } = await withTransaction(async () => {
    const active = await StatusOverride.find({
      componentKey: component.key,
      clearedAt: { $exists: false },
      from: { $lte: now },
      to: { $gt: now },
    }).lean<IStatusOverrideDoc[]>();
    if (active.length === 0) throw new NotFoundError('The component has no active pin or suppression');
    const bumped = await bumpVersion(component);
    await StatusOverride.updateMany(
      { componentKey: component.key, clearedAt: { $exists: false }, from: { $lte: now }, to: { $gt: now } },
      { $set: { clearedAt: now, clearedBy: actorId(req) } },
      { runValidators: true }
    );
    await recordAdminActionFromRequest(req, {
      action: 'status.component.unpinned',
      target: componentTarget(component),
      summary: `Cleared the pin or suppression on ${component.publicSlug}`,
      reason: input.reason,
      details: {
        cleared: active.map(override => ({ kind: override.kind, state: override.state, until: override.to })),
      },
    });
    return { cleared: active.length, updated: bumped };
  });
  return { cleared, component: view(updated), ...(await publishAfterWrite()) };
}

export async function correctHistory(
  req: StatusRequest,
  publicSlug: string,
  input: Input<typeof HistoryCorrectionSchema>
) {
  const component = await loadForWrite(publicSlug, input.version);
  await requireStatusStepUp(req);
  const now = new Date();
  if (input.to > now) throw new BadRequestError('A correction cannot reach into the future');
  const { correction, updated } = await withTransaction(async () => {
    const bumped = await bumpVersion(component);
    const [created] = await StatusHistoryCorrection.create([
      {
        componentKey: component.key,
        from: input.from,
        to: input.to,
        treatAs: input.treatAs,
        reason: input.reason,
        actorId: actorId(req),
      },
    ]);
    await recordAdminActionFromRequest(req, {
      action: 'status.component.history_corrected',
      target: componentTarget(component),
      summary: `Treated ${component.publicSlug} history as ${input.treatAs} for a range`,
      reason: input.reason,
      details: { from: input.from, to: input.to, treatAs: input.treatAs },
    });
    return { correction: created.toObject(), updated: bumped };
  });
  await afterCommit('dirty-day mark', () =>
    markDaysDirty(daysTouchedByCorrection({ from: input.from, to: input.to }, now))
  );
  return {
    correction: withoutStorageFields(correction),
    component: view(updated),
    ...(await publishAfterWrite()),
  };
}
