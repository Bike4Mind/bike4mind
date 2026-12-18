import type { QueryFilter } from 'mongoose';
import {
  checkFileSize,
  INCIDENT_STATUSES,
  isHttpOrHttpsUrl,
  projectPublicSnapshot,
  StatusProjectionError,
  STATUS_HARD_STALE_AFTER_SECONDS,
  STATUS_UPTIME_WINDOW_DAYS,
  UPCOMING_MAINTENANCE_DAYS,
  type DisplayState,
  type ProjectedSnapshot,
  type ProjectionInput,
  type StatusComponentDoc,
  type StatusComponentRuntime,
  type StatusIncidentDoc,
  type UptimeComponentInput,
} from '@bike4mind/common/status';
import {
  StatusComponent,
  StatusDailyRollup,
  StatusIncident,
  StatusOverride,
  StatusProbeState,
  StatusRunState,
  StatusSnapshot,
  STATUS_RUN_STATE_ID,
  type IStatusOverrideDoc,
  type IStatusRunStateDoc,
} from '@bike4mind/database';
import { computeComponentAutomatic } from './componentState';
import { CORE_GROUPS } from './derive';
import { buildEcosystemFiles, loadListedProducts, planEcosystemDeletes, staleProductKeys } from './ecosystem';
import { DUE_TOLERANCE_MS, PROBE_STALE_INTERVALS } from './schedule';
import type { StatusProbe } from './registry';
import { toUptimeComponentInput } from './rollup';
import { shiftDay, utcDayKey } from './uptime';
import { buildStatusJson } from './statusJson';
import { renderStatusBadge, renderUnknownBadge } from './badge';
import {
  componentNamesOf,
  productUnfurlStaticDescription,
  productUnfurlTitle,
  renderProductUnfurlHtml,
} from './productUnfurl';
import {
  buildAtomFeed,
  buildFeedInput,
  buildProductFeedInput,
  buildRssFeed,
  feedIncidentIds,
  feedIncidentIdsFor,
} from './feeds';
import {
  archiveFileKey,
  incidentFileKey,
  isEcosystemKind,
  isS3OnlyKind,
  productBadgeKey,
  productFeedKey,
  productUnfurlKey,
  UNKNOWN_BADGE_KEY,
  type ProductFeedFormat,
  type PublicFile,
  type PublishBatch,
  type StatusPublisher,
} from './publish/types';

export { buildStatusJson };

export const PUBLISH_WRITE_DEADLINE_MS = 15_000;
export const FULL_PUBLISH_INTERVAL_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_MS = 2 * STATUS_UPTIME_WINDOW_DAYS * DAY_MS;
const OPEN_STATUSES = INCIDENT_STATUSES.filter(status => status !== 'resolved');
const PUBLIC_FIELDS = '-internalNotes -updates.editHistory';
const MAX_PUBLISH_WARNINGS = 50;
const CHANGE_OVERLAP_MS = 60_000;
const SERVER_STATUS_PROBE_KEY = 'server.status';

export interface StatusPageConfig {
  title: string;
  appUrl: string;
  /** The page's own address: the status site origin, or the app's /status path. */
  statusPageUrl: string;
  linkHosts: string[];
  supportEmail: string | null;
}

export type SnapshotProbe = Pick<StatusProbe, 'key' | 'componentKey' | 'tier' | 'intervalSec'>;

type ProbeStateLike = { probeKey: string; state: DisplayState; lastResultAt: Date; pageNotice?: 'offline' };
type OverrideLike = Pick<IStatusOverrideDoc, 'componentKey' | 'kind' | 'state' | 'from'>;

/** Pins and suppressions already filtered to those in force; the newest pin wins. */
export function buildComponentRuntimes(input: {
  components: readonly StatusComponentDoc[];
  probes: readonly SnapshotProbe[];
  states: ReadonlyMap<string, ProbeStateLike>;
  overrides: readonly OverrideLike[];
  now: Date;
}): StatusComponentRuntime[] {
  const pins = new Map<string, OverrideLike>();
  const suppressed = new Set<string>();
  for (const override of [...input.overrides].sort((a, b) => a.from.getTime() - b.from.getTime())) {
    if (override.kind === 'suppress') suppressed.add(override.componentKey);
    else if (override.state) pins.set(override.componentKey, override);
  }
  return input.components.map(component => {
    const automatic = computeComponentAutomatic({
      componentKey: component.key,
      source: component.source,
      probeKeys: component.probeKeys,
      monitoring: component.monitoring,
      probes: input.probes,
      states: input.states,
      now: input.now,
    });
    const fallback: DisplayState = component.monitoring === 'manual' ? 'operational' : 'unknown';
    return {
      component,
      automaticState: automatic?.automaticState ?? fallback,
      ...(automatic?.vendorFeed === undefined ? {} : { vendorFeed: automatic.vendorFeed }),
      activePin: pins.get(component.key)?.state ?? null,
      suppressed: suppressed.has(component.key),
    };
  });
}

export function overridesInForce(now: Date) {
  return StatusOverride.find({ clearedAt: { $exists: false }, from: { $lte: now }, to: { $gt: now } }).lean<
    IStatusOverrideDoc[]
  >();
}

export interface SnapshotInputs {
  components: StatusComponentRuntime[];
  incidents: StatusIncidentDoc[];
  /** Incidents changed since the previous full run: the only per-incident objects rewritten. */
  changedIds: Set<string>;
  /** Years whose archive is rewritten. */
  changedYears: Set<string>;
  retractedIds: string[];
  uptime: UptimeComponentInput[];
  notice: 'offline' | null;
}

type IncidentFilter = QueryFilter<StatusIncidentDoc>;

/** Writers' clocks differ slightly from this one, so the window opens a little before the last run. */
const changedAfter = (since: Date) => ({ $gt: new Date(since.getTime() - CHANGE_OVERLAP_MS) });

const loadIncidents = (filter: IncidentFilter) =>
  StatusIncident.find({ published: true, ...filter })
    .select(PUBLIC_FIELDS)
    .lean<StatusIncidentDoc[]>();

/** What the summary reads: open incidents and maintenance running now or starting within the upcoming window. */
const loadSummaryIncidents = (now: Date) =>
  loadIncidents({
    retracted: { $exists: false },
    $or: [
      { kind: 'incident', status: { $in: OPEN_STATUSES } },
      {
        kind: 'maintenance',
        scheduledStartAt: {
          $gte: new Date(now.getTime() - LOOKBACK_MS),
          $lte: new Date(now.getTime() + UPCOMING_MAINTENANCE_DAYS * DAY_MS),
        },
        scheduledEndAt: { $gt: now },
      },
    ],
  });

/** What incidents.json lists: open ones plus anything that ended inside the window. */
const loadWindowIncidents = (now: Date) => {
  const windowStart = new Date(now.getTime() - STATUS_UPTIME_WINDOW_DAYS * DAY_MS);
  const lookback = new Date(now.getTime() - LOOKBACK_MS);
  return loadIncidents({
    retracted: { $exists: false },
    $or: [
      { kind: 'incident', status: { $in: OPEN_STATUSES } },
      { kind: 'incident', status: 'resolved', startedAt: { $gte: lookback }, resolvedAt: { $gte: windowStart } },
      { kind: 'maintenance', scheduledStartAt: { $gte: lookback }, scheduledEndAt: { $gte: windowStart } },
    ],
  });
};

const loadYear = (year: number) =>
  loadIncidents({
    retracted: { $exists: false },
    startedAt: { $gte: new Date(Date.UTC(year, 0, 1)), $lt: new Date(Date.UTC(year + 1, 0, 1)) },
  });

const listsAny = (body: string, ids: ReadonlySet<string>): boolean => {
  try {
    const rows = (JSON.parse(body) as { incidents?: { id?: string }[] }).incidents ?? [];
    return rows.some(row => row.id !== undefined && ids.has(row.id));
  } catch {
    return true;
  }
};

/** Years whose stored archive lists one of these incidents; an archive that cannot be read counts too. */
async function archiveYearsListing(ids: ReadonlySet<string>): Promise<number[]> {
  if (ids.size === 0) return [];
  const stored = await StatusSnapshot.find({ key: { $regex: '^archive/' } })
    .select('key body')
    .lean<{ key: string; body: string }[]>();
  return stored.flatMap(({ key, body }) => {
    const year = Number(/^archive\/(\d{4})\.json$/.exec(key)?.[1]);
    return Number.isInteger(year) && listsAny(body, ids) ? [year] : [];
  });
}

export interface LoadScope {
  /** Everything incidents.json, the per-incident objects, the archives and uptime.json need. */
  full: boolean;
  /** The generation time of the previous full run, or the epoch when there was none. */
  since: Date;
  /** Incidents a full run rewrites as if they had changed. */
  rewriteIds?: readonly string[];
}

export async function loadSnapshotInputs(args: {
  now: Date;
  probes: readonly SnapshotProbe[];
  scope: LoadScope;
  /** What a summary-only run already read, so the decision and the summary see the same incidents. */
  summaryIncidents?: StatusIncidentDoc[];
}): Promise<SnapshotInputs> {
  const { now, probes, scope } = args;
  const today = utcDayKey(now);
  const [components, stateDocs, overrides] = await Promise.all([
    StatusComponent.find({ retiredAt: { $exists: false } }).lean<StatusComponentDoc[]>(),
    StatusProbeState.find({}).lean<ProbeStateLike[]>(),
    overridesInForce(now),
  ]);
  const states = new Map(stateDocs.map(doc => [doc.probeKey, doc]));
  const runtimes = buildComponentRuntimes({ components, probes, states, overrides, now });

  const byId = new Map<string, StatusIncidentDoc>();
  const sinceLastRun = { updatedAt: changedAfter(scope.since) };
  const changedFilter = scope.rewriteIds?.length
    ? { $or: [sinceLastRun, { publicId: { $in: scope.rewriteIds } }] }
    : sinceLastRun;
  const changed = scope.full ? await loadIncidents(changedFilter) : [];
  const changedIds = new Set(changed.map(doc => doc.publicId));
  const years = new Set([
    ...changed.map(doc => doc.startedAt.getUTCFullYear()),
    ...(await archiveYearsListing(changedIds)),
  ]);
  const groups = scope.full
    ? await Promise.all([loadWindowIncidents(now), ...[...years].map(loadYear)])
    : [args.summaryIncidents ?? (await loadSummaryIncidents(now))];
  for (const doc of [...groups.flat(), ...changed]) byId.set(doc.publicId, doc);

  let uptime: UptimeComponentInput[] = [];
  if (scope.full) {
    const probedKeys = components.filter(c => c.monitoring === 'probed').map(c => c.key);
    const rollups =
      probedKeys.length === 0
        ? []
        : await StatusDailyRollup.find({
            componentKey: { $in: probedKeys },
            day: { $gte: shiftDay(today, -(STATUS_UPTIME_WINDOW_DAYS - 1)), $lte: today },
          }).lean();
    uptime = probedKeys.map(key =>
      toUptimeComponentInput(
        key,
        rollups.filter(row => row.componentKey === key),
        today
      )
    );
  }

  const serverProbe = probes.find(p => p.key === SERVER_STATUS_PROBE_KEY);
  const serverState = states.get(SERVER_STATUS_PROBE_KEY);
  const noticeFresh =
    serverState !== undefined &&
    now.getTime() - serverState.lastResultAt.getTime() <=
      PROBE_STALE_INTERVALS * (serverProbe?.intervalSec ?? 60) * 1000;

  return {
    components: runtimes,
    incidents: [...byId.values()].map(doc => ({
      ...doc,
      internalNotes: [],
      updates: doc.updates.map(update => ({ ...update, editHistory: [] })),
    })),
    changedIds,
    changedYears: new Set([...years].map(String)),
    retractedIds: changed.filter(doc => doc.retracted).map(doc => doc.publicId),
    uptime,
    notice: noticeFresh && serverState?.pageNotice === 'offline' ? 'offline' : null,
  };
}

const SIZE_KEY = {
  incidents: 'incidents',
  incident: 'incident',
  archive: 'archive',
  uptime: 'uptime',
  statusJson: 'statusJson',
} as const;

export interface BuiltSnapshot {
  batch: PublishBatch;
  warnings: string[];
  projected: ProjectedSnapshot;
}

/** `summary` writes the summary and status only; `full` also writes the files named here (all when unset). */
export type SnapshotScope =
  { kind: 'summary' } | { kind: 'full'; incidentIds?: ReadonlySet<string>; archiveYears?: ReadonlySet<string> };

const INDEX_WARNING = /^(incidents_index|archive_|uptime)/;
const SUMMARY_FILES: ReadonlySet<string> = new Set(['summary', 'incident']);

/** The site's feeds, built from the incidents a full run has loaded: the window always covers the newest ones. */
function feedFiles(projected: ProjectedSnapshot, page: StatusPageConfig): PublicFile[] {
  const siteUrl = page.statusPageUrl.replace(/\/+$/, '');
  const details = feedIncidentIds(projected.incidentsIndex).flatMap(id => projected.incidentFiles[id] ?? []);
  const input = (format: 'atom' | 'rss') =>
    buildFeedInput(projected.summary, projected.incidentsIndex, details, siteUrl, `${siteUrl}/data/v1/feed.${format}`);
  return [
    { kind: 'feedAtom', key: 'feed.atom', data: buildAtomFeed(input('atom')) },
    { kind: 'feedRss', key: 'feed.rss', data: buildRssFeed(input('rss')) },
  ];
}

/**
 * Each written product's feeds, built only on a full run, which loads every incident in the index; a product
 * published between full runs gets its feeds at the next one (FULL_PUBLISH_INTERVAL_MS at most).
 */
export function productFeedFiles(
  ecosystemFiles: readonly PublicFile[],
  projected: ProjectedSnapshot,
  page: StatusPageConfig
): PublicFile[] {
  const siteUrl = page.statusPageUrl.replace(/\/+$/, '');
  return ecosystemFiles.flatMap<PublicFile>(file => {
    if (file.kind !== 'ecosystemProduct') return [];
    const { slug, dependsOn } = file.data.product;
    const details = feedIncidentIdsFor(projected.incidentsIndex, dependsOn).flatMap(
      id => projected.incidentFiles[id] ?? []
    );
    const input = (format: ProductFeedFormat) =>
      buildProductFeedInput(
        file.data,
        projected.summary,
        projected.incidentsIndex,
        details,
        siteUrl,
        `${siteUrl}/data/v1/${productFeedKey(slug, format)}`
      );
    return [
      { kind: 'ecosystemFeedAtom', key: productFeedKey(slug, 'atom'), data: buildAtomFeed(input('atom')) },
      { kind: 'ecosystemFeedRss', key: productFeedKey(slug, 'rss'), data: buildRssFeed(input('rss')) },
    ];
  });
}

/**
 * Every written product's badge plus the fixed unknown badge, on every run: the status site's edge function
 * turns a badge whose generated-at metadata is past the hard-stale threshold into the unknown one.
 */
export function badgeFiles(ecosystemFiles: readonly PublicFile[]): PublicFile[] {
  const badges = ecosystemFiles.flatMap<PublicFile>(file =>
    file.kind === 'ecosystemProduct'
      ? [
          {
            kind: 'ecosystemBadge',
            key: productBadgeKey(file.data.product.slug),
            data: {
              svg: renderStatusBadge({ label: file.data.product.name, state: file.data.product.state }),
              generatedAt: file.data.generatedAt,
              hardStaleAfterSeconds: file.data.hardStaleAfterSeconds ?? STATUS_HARD_STALE_AFTER_SECONDS,
            },
          },
        ]
      : []
  );
  return [{ kind: 'ecosystemBadgeUnknown', key: UNKNOWN_BADGE_KEY, data: renderUnknownBadge() }, ...badges];
}

/** Each written product's link-preview stub, which the status site's edge serves to chat unfurlers. */
export function productUnfurlFiles(
  ecosystemFiles: readonly PublicFile[],
  summary: ProjectedSnapshot['summary'],
  page: StatusPageConfig
): PublicFile[] {
  const siteUrl = page.statusPageUrl.replace(/\/+$/, '');
  const names = componentNamesOf(summary);
  return ecosystemFiles.flatMap<PublicFile>(file =>
    file.kind === 'ecosystemProduct'
      ? [
          {
            kind: 'ecosystemUnfurl',
            key: productUnfurlKey(file.data.product.slug),
            data: renderProductUnfurlHtml({
              title: productUnfurlTitle(file.data),
              description: productUnfurlStaticDescription(file.data, names),
              url: `${siteUrl}/products/${file.data.product.slug}`,
              siteName: summary.page.title,
            }),
          },
        ]
      : []
  );
}

/** Files in write order: per-incident objects, archives, index, feeds, uptime, then the summary and status last. */
export function buildSnapshot(
  input: ProjectionInput,
  retractedIds: readonly string[],
  page: StatusPageConfig,
  scope: SnapshotScope = { kind: 'full' }
): BuiltSnapshot {
  if (!isHttpOrHttpsUrl(page.appUrl)) throw new StatusProjectionError('the app url is not an http or https url');
  const projected = projectPublicSnapshot(input);
  const tail: PublicFile[] = [
    { kind: 'summary', key: 'summary.json', data: projected.summary },
    { kind: 'statusJson', key: 'status.json', data: buildStatusJson(projected.summary, page.statusPageUrl) },
  ];
  const hasRows = (year: string) => (projected.archives[year]?.incidents.length ?? 0) > 0;
  const files: PublicFile[] =
    scope.kind === 'summary'
      ? tail
      : [
          ...Object.keys(projected.incidentFiles)
            .filter(id => !scope.incidentIds || scope.incidentIds.has(id))
            .sort()
            .map<PublicFile>(id => ({ kind: 'incident', key: incidentFileKey(id), data: projected.incidentFiles[id] })),
          ...Object.keys(projected.archives)
            .filter(year => hasRows(year) && (!scope.archiveYears || scope.archiveYears.has(year)))
            .sort()
            .map<PublicFile>(year => ({ kind: 'archive', key: archiveFileKey(year), data: projected.archives[year] })),
          { kind: 'incidents', key: 'incidents.json', data: projected.incidentsIndex },
          ...feedFiles(projected, page),
          { kind: 'uptime', key: 'uptime.json', data: projected.uptime },
          ...tail,
        ];

  const dropped = projected.dropped.filter(drop => scope.kind === 'full' || SUMMARY_FILES.has(drop.file));
  const warnings = [
    ...projected.warnings.filter(warning => scope.kind === 'full' || !INDEX_WARNING.test(warning)),
    ...dropped.map(drop => `dropped_${drop.file}:${drop.ref}:${drop.reason}`),
  ];
  for (const file of files) {
    if (file.kind === 'summary' || isEcosystemKind(file.kind) || isS3OnlyKind(file.kind)) continue;
    if (!checkFileSize(SIZE_KEY[file.kind], JSON.stringify(file.data)).withinCap)
      warnings.push(`${file.kind}_over_cap`);
  }

  const retracted = new Set(retractedIds);
  // A year whose archive failed the strict parse keeps its stored copy rather than being deleted.
  const droppedYears = new Set(projected.dropped.filter(drop => drop.file === 'archive').map(drop => drop.ref));
  const deleteKeys =
    scope.kind === 'summary'
      ? []
      : [
          ...[...retracted].filter(id => !(id in projected.incidentFiles)).map(incidentFileKey),
          ...[...(scope.archiveYears ?? [])]
            .filter(year => !hasRows(year) && !droppedYears.has(year))
            .map(archiveFileKey),
        ];
  return { batch: { files, deleteKeys }, warnings, projected };
}

export interface PublishRuntime {
  clock: () => Date;
  publishers: readonly StatusPublisher[];
  page: StatusPageConfig;
  probes: readonly SnapshotProbe[];
}

export interface PublishResult {
  seq: number;
  warnings: string[];
  written: number;
  full: boolean;
}

export interface PublishOptions {
  /** An admin publish always takes the full path. */
  full?: boolean;
  /** Appended to the build's warnings in StatusRunState.publishWarnings. */
  warnings?: readonly string[];
}

/** The per-tick change check stays on the startedAt index; an older edit waits for the next scheduled full run. */
export async function needsFullRun(args: {
  now: Date;
  since: Date | null;
  full?: boolean;
  /** Read before this decision: whatever the summary will show. */
  summaryIncidents: readonly Pick<StatusIncidentDoc, 'publicId' | 'updatedAt'>[];
}): Promise<boolean> {
  const { now, since, summaryIncidents } = args;
  if (args.full || since === null) return true;
  if (now.getTime() - since.getTime() >= FULL_PUBLISH_INTERVAL_MS - DUE_TOLERANCE_MS) return true;
  const floor = since.getTime() - CHANGE_OVERLAP_MS;
  if (summaryIncidents.some(doc => doc.updatedAt.getTime() > floor)) return true;
  const recent = { $gte: new Date(now.getTime() - LOOKBACK_MS) };
  return (await StatusIncident.exists({ published: true, startedAt: recent, updatedAt: changedAfter(since) })) !== null;
}

/** The ids among these with no stored per-incident object. */
async function incidentsWithoutFile(ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const stored = await StatusSnapshot.find({ key: { $in: ids.map(incidentFileKey) } })
    .select('key')
    .lean<{ key: string }[]>();
  const keys = new Set(stored.map(doc => doc.key));
  return ids.filter(id => !keys.has(incidentFileKey(id)));
}

/** The projection input a publish builds from the run state and the loaded inputs. */
export function projectionInputFor(
  runtime: Pick<PublishRuntime, 'page'>,
  runState: Pick<
    IStatusRunStateDoc,
    'seq' | 'probesAsOf' | 'lastTrigger' | 'breakglassAppliedSeq' | 'externalIgnoredUntil'
  >,
  now: Date,
  inputs: SnapshotInputs
): ProjectionInput {
  return {
    now,
    seq: runState.seq,
    probesAsOf: runState.probesAsOf ?? new Date(0),
    probesTrigger: runState.lastTrigger ?? null,
    breakglassAppliedSeq: runState.breakglassAppliedSeq,
    externalIgnoredUntil: runState.externalIgnoredUntil ?? null,
    page: {
      title: runtime.page.title,
      appUrl: runtime.page.appUrl,
      linkHosts: runtime.page.linkHosts,
      supportEmail: runtime.page.supportEmail,
    },
    notice: inputs.notice,
    groups: CORE_GROUPS,
    components: inputs.components,
    incidents: inputs.incidents,
    uptime: inputs.uptime,
  };
}

/** The change window opens at the oldest point any publisher still lacks; null when one has never synced. */
async function oldestSync(storeSince: Date | null, publishers: readonly StatusPublisher[]): Promise<Date | null> {
  let since = storeSince;
  for (const publisher of publishers) {
    if (!publisher.lastSyncedAt || since === null) continue;
    const synced = await publisher.lastSyncedAt();
    if (synced === null) return null;
    if (synced < since) since = synced;
  }
  return since;
}

/**
 * Runs inside the publish lease. Every publisher is attempted in order and the first failure is
 * rethrown after all ran; probesAsOf is read from the run state, never written here.
 */
export async function publishSnapshotInLease(
  runtime: PublishRuntime,
  options: PublishOptions = {}
): Promise<PublishResult> {
  const leaseHeldAt = runtime.clock();
  const runState = await StatusRunState.findOneAndUpdate(
    { _id: STATUS_RUN_STATE_ID },
    { $inc: { seq: 1 } },
    { returnDocument: 'after', runValidators: true }
  ).lean<IStatusRunStateDoc>();
  if (!runState) throw new Error('The status run state is missing');

  const now = runtime.clock();
  const stored = await StatusSnapshot.findOne({ key: 'incidents.json' })
    .select('generatedAt')
    .lean<{ generatedAt: Date }>();
  const since = await oldestSync(stored?.generatedAt ?? null, runtime.publishers);
  const summaryIncidents = options.full || since === null ? [] : await loadSummaryIncidents(now);
  let components: StatusComponentRuntime[] = [];
  const build = async (fullRun: boolean, rewriteIds: readonly string[] = []) => {
    const inputs = await loadSnapshotInputs({
      now,
      probes: runtime.probes,
      scope: { full: fullRun, since: since ?? new Date(0), rewriteIds },
      summaryIncidents,
    });
    components = inputs.components;
    return buildSnapshot(
      projectionInputFor(runtime, runState, now, inputs),
      inputs.retractedIds,
      runtime.page,
      fullRun
        ? { kind: 'full', incidentIds: inputs.changedIds, archiveYears: inputs.changedYears }
        : { kind: 'summary' }
    );
  };

  let full = await needsFullRun({ now, since, full: options.full, summaryIncidents });
  let built = await build(full);
  // Only what the projection publishes can be missing: a record it drops never gets an object.
  // A full run writes only changed incidents, so it checks too.
  const missing = await incidentsWithoutFile(Object.keys(built.projected.incidentFiles));
  const batchKeys = new Set(built.batch.files.map(file => file.key));
  if (missing.some(id => !batchKeys.has(incidentFileKey(id)))) {
    full = true;
    built = await build(true, missing);
  }

  const { staleAfterSeconds, hardStaleAfterSeconds } = built.projected.summary;
  const ecosystem = await buildEcosystemBatch(now, runState.seq, components, {
    staleAfterSeconds,
    hardStaleAfterSeconds,
  });
  const ecosystemDeletes =
    ecosystem.kind === 'ready'
      ? planEcosystemDeletes({
          pendingKeys: runState.pendingEcosystemDeleteKeys ?? [],
          staleKeys: ecosystem.deleteKeys,
          files: ecosystem.files,
        })
      : [];
  const currentSequence = { _id: STATUS_RUN_STATE_ID, seq: runState.seq };
  if (ecosystem.kind === 'ready' && (ecosystemDeletes.length > 0 || runState.pendingEcosystemDeleteKeys?.length)) {
    // Mongo may remove the only discoverable snapshot; commit the retry intent first.
    const staged = await StatusRunState.updateOne(
      currentSequence,
      { $set: { pendingEcosystemDeleteKeys: ecosystemDeletes } },
      { runValidators: true }
    );
    if (staged.matchedCount !== 1) throw new Error('The status publish sequence changed before deletion staging');
  }
  const productFeeds =
    full && ecosystem.kind === 'ready' ? productFeedFiles(ecosystem.files, built.projected, runtime.page) : [];
  const badges = ecosystem.kind === 'ready' ? badgeFiles(ecosystem.files) : [];
  const unfurls =
    ecosystem.kind === 'ready' ? productUnfurlFiles(ecosystem.files, built.projected.summary, runtime.page) : [];
  const batch: PublishBatch = {
    files: [...ecosystem.files, ...badges, ...unfurls, ...productFeeds, ...built.batch.files],
    deleteKeys: [...new Set([...ecosystemDeletes, ...built.batch.deleteKeys])],
  };
  const warnings = [...built.warnings, ...ecosystem.warnings];

  const ctx = {
    seq: runState.seq,
    now,
    probesAsOf: runState.probesAsOf ?? new Date(0),
    deadlineAt: leaseHeldAt.getTime() + PUBLISH_WRITE_DEADLINE_MS,
    nowMs: () => runtime.clock().getTime(),
  };
  const failures: unknown[] = [];
  let written = 0;
  for (const publisher of runtime.publishers) {
    try {
      written += (await publisher.publish(batch, ctx)).written;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0 && ecosystemDeletes.length > 0 && runtime.publishers.length > 0) {
    try {
      const acknowledged = await StatusRunState.updateOne(
        currentSequence,
        { $pull: { pendingEcosystemDeleteKeys: { $in: ecosystemDeletes } } },
        { runValidators: true }
      );
      if (acknowledged.matchedCount !== 1)
        throw new Error('The status publish sequence changed before deletion acknowledgement');
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await StatusRunState.updateOne(
      currentSequence,
      { $set: { publishWarnings: [...warnings, ...(options.warnings ?? [])].slice(-MAX_PUBLISH_WARNINGS) } },
      { runValidators: true }
    );
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) throw failures[0];
  return { seq: runState.seq, warnings, written, full };
}

type EcosystemBatch =
  | { kind: 'ready'; files: PublicFile[]; deleteKeys: string[]; warnings: string[] }
  | { kind: 'skipped'; files: []; deleteKeys: []; warnings: string[] };

/** A registry that cannot be read or projected costs only the ecosystem files; the hub files still publish. */
async function buildEcosystemBatch(
  now: Date,
  seq: number,
  components: readonly StatusComponentRuntime[],
  staleness: { staleAfterSeconds: number; hardStaleAfterSeconds: number }
): Promise<EcosystemBatch> {
  try {
    const built = buildEcosystemFiles({ now, seq, products: await loadListedProducts(), components, staleness });
    return {
      kind: 'ready',
      files: built.files,
      deleteKeys: await staleProductKeys(built.files),
      warnings: built.warnings,
    };
  } catch (error) {
    return {
      kind: 'skipped',
      files: [],
      deleteKeys: [],
      warnings: [`ecosystem_skipped:${error instanceof Error ? error.name : 'unknown'}`],
    };
  }
}
