import type { Types } from 'mongoose';
import {
  displayedBaseState,
  INCIDENT_STATUSES,
  isActive,
  overallImpactFromComponents,
  renderTemplate,
  type ComponentImpact,
  type DisplayState,
  type StatusComponentRuntime,
  type StatusIncidentDoc,
} from '@bike4mind/common/status';
import { StatusIncident } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { probeFeedsComponent } from './componentState';
import { productIntervalKey } from './ecosystem';
import { mintUpdateId, SYSTEM_AUTHOR_ID, uniquePublicId } from './incidents';
import type { SnapshotProbe } from './snapshot';

export const AUTO_DRAFT_REPING_MINUTES = [10, 20] as const;
export const AUTO_DRAFT_DISCARD_AFTER_RECOVERY_MS = 60 * 60 * 1000;

const MARKER = {
  recovered: 'auto_draft.recovered',
  impaired: 'auto_draft.impaired',
  created: 'auto_draft.created_ping',
  ping: (minutes: number) => `auto_draft.ping.${minutes}`,
} as const;
const OPEN_INCIDENT_STATUSES = INCIDENT_STATUSES.filter(status => status !== 'resolved');

const IMPAIRED: readonly DisplayState[] = ['partial_outage', 'major_outage'];
const RECOVERED: readonly DisplayState[] = ['operational', 'degraded'];
const MAX_TITLE_COMPONENTS = 3;

export interface AutoDraftNotification {
  kind: 'created' | 'reping';
  incidentId: string;
  componentNames: string[];
  minutesOpen: number;
}

export type AutoDraftNotifier = (notification: AutoDraftNotification) => Promise<void>;

export interface AutoDraftDeps {
  notify?: AutoDraftNotifier | null;
  /** Slack pings run only where a status site is configured. */
  siteConfigured: boolean;
  /** Checked right before a draft is created; false means the probe lease is gone and nothing is created. */
  confirmLease?: () => Promise<boolean>;
}

export interface AutoDraftInput {
  now: Date;
  /** Raw automatic state, as the projection reads it. */
  runtimes: readonly StatusComponentRuntime[];
  probes: readonly SnapshotProbe[];
  probeStates: ReadonlyMap<string, { state: DisplayState; lastChangeAt: Date }>;
  /**
   * Probed external products; each impaired one gets a draft of its own, keyed `product:<key>`. Undefined
   * when the product list or product phase failed: product drafts are then left alone instead of read as recovered.
   */
  products?: readonly { key: string; name: string; state: DisplayState }[];
}

export interface AutoDraftResult {
  /** Components the summary would mark as detected automatically; the paging metric counts them. */
  impairmentCount: number;
  createdIncidentId: string | null;
  createdProductIncidentIds: string[];
  repings: number;
  discarded: number;
}

type DraftIncident = Pick<
  StatusIncidentDoc,
  'publicId' | 'published' | 'components' | 'createdAt' | 'internalNotes'
> & { _id: Types.ObjectId };

type PublishedIncident = Pick<StatusIncidentDoc, 'published' | 'components' | 'status' | 'kind' | 'resolvedAt'>;

function isHubRow(runtime: StatusComponentRuntime): boolean {
  const { component } = runtime;
  return component.visibility === 'public' && component.monitoring === 'probed' && !component.retiredAt;
}

function latestRecoveryMarker(incident: DraftIncident): 'recovered' | 'impaired' | null {
  for (let i = incident.internalNotes.length - 1; i >= 0; i--) {
    const note = incident.internalNotes[i];
    if (note.authorId !== SYSTEM_AUTHOR_ID) continue;
    if (note.body === MARKER.recovered) return 'recovered';
    if (note.body === MARKER.impaired) return 'impaired';
  }
  return null;
}

function recoveredAt(incident: DraftIncident): Date | null {
  const last = [...incident.internalNotes]
    .reverse()
    .find(n => n.authorId === SYSTEM_AUTHOR_ID && n.body === MARKER.recovered);
  return last?.at ?? null;
}

const pushMarker = (incident: DraftIncident, body: string, at: Date, onlyOnce: boolean) =>
  StatusIncident.updateOne(
    { _id: incident._id, ...(onlyOnce ? { 'internalNotes.body': { $ne: body } } : {}) },
    { $push: { internalNotes: { at, authorId: SYSTEM_AUTHOR_ID, body } } },
    { runValidators: true }
  );

const STATE_BODIES: string[] = [MARKER.recovered, MARKER.impaired];

/** Only the newest recovered/impaired note is ever read, so a new one replaces the old in place. */
async function setStateMarker(incident: DraftIncident, body: string, at: Date): Promise<void> {
  const exists = incident.internalNotes.some(
    note => note.authorId === SYSTEM_AUTHOR_ID && STATE_BODIES.includes(note.body)
  );
  if (!exists) {
    await pushMarker(incident, body, at, false);
    return;
  }
  await StatusIncident.updateOne(
    { _id: incident._id },
    { $set: { 'internalNotes.$[state].body': body, 'internalNotes.$[state].at': at } },
    {
      runValidators: true,
      arrayFilters: [{ 'state.authorId': SYSTEM_AUTHOR_ID, 'state.body': { $in: STATE_BODIES } }],
    }
  );
}

function titleFor(names: readonly string[]): string {
  return names.length > MAX_TITLE_COMPONENTS
    ? 'Investigating issues with multiple components'
    : `Investigating issues with ${names.join(', ')}`;
}

/** The public probes that are impaired on the candidates, and when the earliest of them changed. */
export function detectionEvidence(
  candidates: readonly StatusComponentRuntime[],
  input: Pick<AutoDraftInput, 'now' | 'probes' | 'probeStates'>
): { failingProbes: SnapshotProbe[]; firstFailureAt: Date } {
  const failingProbes = input.probes.filter(
    p =>
      candidates.some(c => probeFeedsComponent(p, c.component)) &&
      p.tier === 'public' &&
      IMPAIRED.includes(input.probeStates.get(p.key)?.state ?? 'unknown')
  );
  const firstFailureAt = new Date(
    Math.min(input.now.getTime(), ...failingProbes.map(p => input.probeStates.get(p.key)!.lastChangeAt.getTime()))
  );
  return { failingProbes, firstFailureAt };
}

interface DraftSpec {
  names: string[];
  components: { componentKey: string; impact: ComponentImpact }[];
  probeKeys: string[];
  firstFailureAt: Date;
}

const impactOf = (state: DisplayState): ComponentImpact =>
  state === 'major_outage' ? 'major_outage' : 'partial_outage';

function componentDraftSpec(candidates: readonly StatusComponentRuntime[], input: AutoDraftInput): DraftSpec {
  const { failingProbes, firstFailureAt } = detectionEvidence(candidates, input);
  return {
    names: candidates.map(c => c.component.name),
    components: candidates.map(c => ({ componentKey: c.component.key, impact: impactOf(c.automaticState) })),
    probeKeys: failingProbes.map(p => p.key),
    firstFailureAt,
  };
}

function productDraftSpec(
  product: { key: string; name: string; state: DisplayState },
  input: AutoDraftInput
): DraftSpec {
  const componentKey = productIntervalKey(product.key);
  const changedAt = input.probeStates.get(componentKey)?.lastChangeAt;
  return {
    names: [product.name],
    components: [{ componentKey, impact: impactOf(product.state) }],
    probeKeys: [componentKey],
    firstFailureAt: changedAt && changedAt < input.now ? changedAt : input.now,
  };
}

async function createDraft(spec: DraftSpec, input: AutoDraftInput): Promise<DraftIncident> {
  const { names, components, probeKeys, firstFailureAt } = spec;
  const publicId = await uniquePublicId();
  const created = await StatusIncident.create({
    publicId,
    kind: 'incident',
    published: false,
    detectedAt: input.now,
    createdAt: input.now,
    source: 'auto_draft',
    classification: 'standard',
    title: titleFor(names),
    status: 'investigating',
    impact: overallImpactFromComponents(components.map(c => c.impact)),
    components,
    startedAt: firstFailureAt,
    updates: [
      {
        updateId: mintUpdateId(),
        at: input.now,
        status: 'investigating',
        body: renderTemplate('investigating', { component: names.join(', ') }).text,
        authorId: SYSTEM_AUTHOR_ID,
        editHistory: [],
      },
    ],
    internalNotes: [
      {
        at: input.now,
        authorId: SYSTEM_AUTHOR_ID,
        body: `Detected by ${probeKeys.join(', ') || 'component state'}; state changed ${firstFailureAt.toISOString()}.`,
      },
    ],
    detection: { firstFailureAt, probeKeys },
    version: 1,
    createdBy: SYSTEM_AUTHOR_ID,
  });
  return {
    _id: created._id,
    publicId,
    published: false,
    components,
    createdAt: input.now,
    internalNotes: [],
  } as DraftIncident;
}

type NotifyOutcome = 'sent' | 'failed' | 'skipped';

async function notifySafely(deps: AutoDraftDeps, notification: AutoDraftNotification): Promise<NotifyOutcome> {
  if (!deps.siteConfigured || !deps.notify) return 'skipped';
  try {
    await deps.notify(notification);
    return 'sent';
  } catch (error) {
    Logger.warn('[status] auto-draft notification failed', {
      errorClass: error instanceof Error ? error.name : 'UnknownError',
    });
    return 'failed';
  }
}

/**
 * One draft per tick for every newly impaired component, plus one per newly impaired product so a product
 * outage is never folded into a hub incident. While it sits unpublished the created ping is
 * retried until it lands, then re-pings go out at fixed minutes, and a draft is discarded after recovery.
 */
export async function runAutoDrafts(input: AutoDraftInput, deps: AutoDraftDeps): Promise<AutoDraftResult> {
  const { now } = input;
  const [published, drafts] = await Promise.all([
    StatusIncident.find({
      published: true,
      status: { $in: OPEN_INCIDENT_STATUSES },
      kind: 'incident',
      retracted: { $exists: false },
    })
      .select('published components status kind resolvedAt')
      .lean<PublishedIncident[]>(),
    StatusIncident.find({
      published: false,
      status: { $in: OPEN_INCIDENT_STATUSES },
      source: 'auto_draft',
      kind: 'incident',
      retracted: { $exists: false },
    })
      .select('publicId published components createdAt internalNotes')
      .lean<DraftIncident[]>(),
  ]);

  const covered = new Set([...published, ...drafts].flatMap(incident => incident.components.map(c => c.componentKey)));
  const acknowledged = new Set(
    published
      .filter(incident => isActive(incident, now))
      .flatMap(incident => incident.components.map(c => c.componentKey))
  );
  const byKey = new Map<string, { name: string; state: DisplayState }>([
    ...input.runtimes.map(r => [r.component.key, { name: r.component.name, state: r.automaticState }] as const),
    ...(input.products ?? []).map(p => [productIntervalKey(p.key), { name: p.name, state: p.state }] as const),
  ]);

  const impaired = input.runtimes.filter(r => isHubRow(r) && IMPAIRED.includes(r.automaticState));
  const impairmentCount = impaired.filter(r => {
    const base = displayedBaseState({ automatic: r.automaticState, pin: r.activePin, suppressed: r.suppressed });
    return base === r.automaticState && !acknowledged.has(r.component.key);
  }).length;

  const result: AutoDraftResult = {
    impairmentCount,
    createdIncidentId: null,
    createdProductIncidentIds: [],
    repings: 0,
    discarded: 0,
  };

  const candidates = impaired.filter(r => !r.activePin && !r.suppressed && !covered.has(r.component.key));
  const impairedProducts = (input.products ?? []).filter(
    p => IMPAIRED.includes(p.state) && !covered.has(productIntervalKey(p.key))
  );
  if (candidates.length > 0 || impairedProducts.length > 0) {
    if (deps.confirmLease && !(await deps.confirmLease())) return result;
    const created: DraftIncident[] = [];
    if (candidates.length > 0) {
      const draft = await createDraft(componentDraftSpec(candidates, input), input);
      result.createdIncidentId = draft.publicId;
      created.push(draft);
    }
    for (const product of impairedProducts) {
      const draft = await createDraft(productDraftSpec(product, input), input);
      result.createdProductIncidentIds.push(draft.publicId);
      created.push(draft);
    }
    drafts.push(...created);
    if (!deps.siteConfigured || !deps.notify) {
      for (const draft of created) Logger.info('[status] auto-draft needs attention', { incidentId: draft.publicId });
    }
  }

  for (const incident of drafts) {
    // With the list loaded, a product missing from it is no longer probed (retired, unlisted or switched to
    // another mode), so its draft reads as recovered and is discarded like any other.
    if (
      input.products === undefined &&
      incident.components.some(c => c.componentKey.startsWith(productIntervalKey('')) && !byKey.has(c.componentKey))
    ) {
      continue;
    }
    const states = incident.components.map(c => byKey.get(c.componentKey)?.state ?? 'operational');
    const stillImpaired = states.some(state => IMPAIRED.includes(state));
    const recovered = states.every(state => RECOVERED.includes(state));
    const marker = latestRecoveryMarker(incident);

    if (recovered && marker !== 'recovered') await setStateMarker(incident, MARKER.recovered, now);
    else if (stillImpaired && marker === 'recovered') await setStateMarker(incident, MARKER.impaired, now);

    if (recovered && marker === 'recovered') {
      const since = recoveredAt(incident);
      if (since && now.getTime() - since.getTime() >= AUTO_DRAFT_DISCARD_AFTER_RECOVERY_MS) {
        // Version 1 means no admin has edited the draft; an edited one is theirs to publish or retract.
        const discarded = await StatusIncident.updateOne(
          { _id: incident._id, published: false, retracted: { $exists: false }, version: 1 },
          {
            $set: {
              retracted: { at: now, by: SYSTEM_AUTHOR_ID, reason: 'Recovered with no update published; discarded.' },
            },
            $inc: { version: 1 },
          },
          { runValidators: true }
        );
        result.discarded += discarded.modifiedCount;
      }
      continue;
    }

    if (!stillImpaired || !deps.siteConfigured || !deps.notify) continue;
    const sent = new Set(incident.internalNotes.map(n => n.body));
    if (sent.has(MARKER.ping(AUTO_DRAFT_REPING_MINUTES[AUTO_DRAFT_REPING_MINUTES.length - 1]))) continue;
    const minutesOpen = (now.getTime() - incident.createdAt.getTime()) / 60_000;
    const due = AUTO_DRAFT_REPING_MINUTES.filter(minutes => minutesOpen >= minutes && !sent.has(MARKER.ping(minutes)));
    const needsCreated = !sent.has(MARKER.created);
    if (!needsCreated && due.length === 0) continue;

    const outcome = await notifySafely(deps, {
      kind: needsCreated ? 'created' : 'reping',
      incidentId: incident.publicId,
      componentNames: incident.components.map(c => byKey.get(c.componentKey)?.name ?? c.componentKey),
      minutesOpen: Math.floor(minutesOpen),
    });
    if (outcome !== 'sent') continue;
    if (needsCreated) await pushMarker(incident, MARKER.created, now, true);
    else result.repings += 1;
    for (const minutes of due) await pushMarker(incident, MARKER.ping(minutes), now, true);
  }
  return result;
}
