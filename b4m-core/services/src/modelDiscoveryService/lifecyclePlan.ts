import {
  LIFECYCLE_SUNSET_STATUSES,
  ModelCatalogRowInput,
  ModelRecordWrite,
  isFieldGroup,
  normalizeAggregatorKey,
  type FieldGroup,
  type ICatalogContributor,
  type IModelCatalogRowInput,
  type IModelDiscoveryState,
  type ModelRecord,
} from '@bike4mind/common';
import type { ResolvedCatalogRecord } from '@bike4mind/llm-adapters';
import omit from 'lodash/omit.js';
import type { AbsenceRecovery } from './absenceRecovery';
import {
  ABSENCE_SOURCE,
  DISCOVERY_CONTRIBUTOR,
  claimedGroups,
  describeSchemaIssues,
  relativeGap,
  reportsSunset,
  snapshotAliasOf,
  type CatalogWritePlan,
} from './catalogWrite';
import type { PerTokenRates } from './pricePlan';
import type {
  CatalogDiffEntry,
  DiscoveredModel,
  DiscoveryAutoRemapPolicy,
  DroppedSourceRecord,
  LifecycleDateChange,
  LifecycleEvidence,
  LifecycleSignalKind,
  LifecycleSuggestion,
  LifecycleTransition,
  SourceContribution,
} from './types';

/** K consecutive successful-run misses before absence alone deprecates a model (sec 5.10). */
export const ABSENCE_MISS_THRESHOLD = 3;

/**
 * ...and how old that streak has to be. Both clauses are required: three runs
 * inside one hour are three views of a single outage, not two days of absence.
 */
export const ABSENCE_MIN_STREAK_MS = 48 * 60 * 60_000;

/** Relative row-count move that reads as a page restructure rather than a model list changing. */
export const DOCS_PARSER_SHIFT_TOLERANCE = 0.2;

/** Smallest listing the shift tolerance can say anything about: 1/DOCS_PARSER_SHIFT_TOLERANCE. */
export const MIN_LISTING_FOR_SHRINK_CHECK = 5;

/** Note prefix on the row the absence protocol appends; mirrors catalogWrite's shape. */
export const ABSENCE_NOTE_PREFIX = 'discovery:absence@';

/** Note prefix on a row that undoes a graduation for a model sighted again (absenceRecovery.ts). */
export const ABSENCE_RECOVERY_NOTE_PREFIX = 'discovery:absence-recovery@';

/** Suggestion `source` when a typed sunset's successor came from our own family heuristic. */
export const HEURISTIC_SOURCE = 'heuristic';

/** Suggestion `source` for a catalog alias listed next to its own dated snapshot. */
export const SNAPSHOT_ALIAS_SOURCE = 'snapshot-alias';

/**
 * The end of the road. Three uses, all the same idea: a docs row may only
 * corroborate a typed signal into one of these, a model already in one is not
 * re-deprecated, and only a model entering one earns a computed successor.
 */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['deprecated', 'retired']);

/** A version-ish id segment: '4', '4.5', 'v2', '20250219'. Never a family word. */
const VERSION_SEGMENT = /^v?\d[\d.]*$/;

export interface DocsLifecycleSignal {
  modelId: string;
  source: string;
  lifecycle: NonNullable<ModelRecord['lifecycle']>;
  /** True when a typed sunset, or a typed date matching a provider's own page, lets this docs row be written. */
  corroborated: boolean;
  /** What corroborated it; a 'provider-date' row is written only once a successor resolves. */
  corroboration?: 'typed-sunset' | 'provider-date';
}

export interface LifecycleSignalsInput {
  contributions: readonly SourceContribution[];
  /** Sources whose parser row count shifted: every docs-derived signal of theirs is dropped. */
  droppedDocsSources?: ReadonlySet<string>;
  /**
   * Models the catalog held when the run started. An aggregator sunset of one of
   * these needs corroboration; a model the run itself introduces does not. Absent
   * means every model counts as held, the fail-closed reading.
   */
  catalogModelIds?: ReadonlySet<string>;
}

/** An aggregator sunset or date-only announcement withheld for operator review. */
export interface AggregatorSunsetSignal {
  modelId: string;
  source: string;
  lifecycle: Partial<NonNullable<ModelRecord['lifecycle']>>;
}

export interface LifecycleSignals {
  /**
   * The contributions the catalog planner may overlay. Every uncorroborated docs
   * lifecycle is removed (no typed sunset, and for a provider's own page no typed
   * date matching one of its dates either), because writing `lifecycle.deprecationDate` IS
   * hiding a model - the runtime picker drops it once the date passes - and a
   * parsed page may never do that alone (sec 5.10 tier 2). `replacedBy` is
   * removed even from the corroborated ones: the auto-remap constraints own that
   * field (sec 8). A provider page sunset corroborated only by a typed date is
   * written once a successor resolves.
   */
  contributions: SourceContribution[];
  /** Every docs lifecycle row this run, allowed through or not; the suggestion channel reads it. */
  docs: Map<string, DocsLifecycleSignal>;
  /**
   * Provider names, in registration order, per model a PROVIDER reported this run in a non-sunset
   * status with no deprecationDate. Docs-tier claims count: catalogWrite only lets this remove a future date.
   * A docs page that lags a deprecation announcement can therefore outrank an aggregator's
   * future date until the page catches up.
   */
  providerUndated: Map<string, string[]>;
  /**
   * Aggregator dates and sunsets withheld from the overlay: one aggregator alone may not
   * deprecate a model the catalog already holds, because the field overlay lets
   * it win whenever the provider lists the model without a lifecycle. Only a
   * provider sunset or both aggregators agreeing writes a sunset status. Date-only
   * announcements remain queue items, even when more than one aggregator repeats them.
   */
  aggregatorSunsets: Map<string, AggregatorSunsetSignal>;
}

/**
 * Apply the docs-parser policy to this run's source records.
 *
 * Pure and evidence-driven: a record is docs-tier unless it says otherwise, so a
 * source that forgets to declare a typed feed loses a transition rather than
 * hiding a model on a parse artifact.
 */
export function planLifecycleSignals({
  contributions,
  droppedDocsSources,
  catalogModelIds,
}: LifecycleSignalsInput): LifecycleSignals {
  const ordered = providersFirst(contributions);

  const typedSunsets = new Set<string>();
  const typedDateAnnouncements = new Map<string, Set<string>>();
  const providerSunsets = new Set<string>();
  const aggregatorSunsetSources = new Map<string, Set<string>>();
  for (const contribution of ordered) {
    for (const record of contribution.records) {
      const status = record.patch?.lifecycle?.status;
      const typed = evidenceOf(record) === 'typed';
      const announced = record.patch?.lifecycle;
      if (typed) {
        for (const date of [announced?.deprecationDate, announced?.retirementDate]) {
          if (date === undefined) continue;
          const dates = typedDateAnnouncements.get(record.modelId) ?? new Set<string>();
          dates.add(date);
          typedDateAnnouncements.set(record.modelId, dates);
        }
      }
      if (!status || !LIFECYCLE_SUNSET_STATUSES.has(status)) continue;
      if (typed) typedSunsets.add(record.modelId);
      if (contribution.kind === 'provider') {
        // A provider's own deprecations page corroborates too, on the same terms
        // a docs row is itself corroborated: terminal status, parser not shifted.
        const docsCounts = TERMINAL_STATUSES.has(status) && !droppedDocsSources?.has(contribution.name);
        if (typed || docsCounts) providerSunsets.add(record.modelId);
      } else if (typed) {
        const sources = aggregatorSunsetSources.get(record.modelId) ?? new Set<string>();
        sources.add(contribution.name);
        aggregatorSunsetSources.set(record.modelId, sources);
      }
    }
  }
  const aggregatorSunsetCorroborated = (modelId: string): boolean =>
    (catalogModelIds !== undefined && !catalogModelIds.has(modelId)) ||
    providerSunsets.has(modelId) ||
    (aggregatorSunsetSources.get(modelId)?.size ?? 0) >= 2;

  const docs = new Map<string, DocsLifecycleSignal>();
  const aggregatorSunsets = new Map<string, AggregatorSunsetSignal>();
  const providerUndated = new Map<string, string[]>();
  const sanitized = ordered.map(contribution => ({
    ...contribution,
    records: contribution.records.map(record => {
      const lifecycle = record.patch?.lifecycle;
      if (!lifecycle) return record;
      const typed = evidenceOf(record) === 'typed';
      // A parser whose row count moved is not evidence of anything this run, not
      // even of a suggestion: the page it read is not the page it was written for.
      if (!typed && droppedDocsSources?.has(contribution.name)) return withoutLifecycle(record);
      if (
        contribution.kind === 'provider' &&
        lifecycle.status !== undefined &&
        !LIFECYCLE_SUNSET_STATUSES.has(lifecycle.status) &&
        lifecycle.deprecationDate === undefined
      ) {
        providerUndated.set(record.modelId, [...(providerUndated.get(record.modelId) ?? []), contribution.name]);
      }
      const claimsSunsetStatus = lifecycle.status !== undefined && LIFECYCLE_SUNSET_STATUSES.has(lifecycle.status);
      const dateOnlyClaim =
        !claimsSunsetStatus && (lifecycle.deprecationDate !== undefined || lifecycle.retirementDate !== undefined);
      const uncorroboratedSunset = claimsSunsetStatus && !aggregatorSunsetCorroborated(record.modelId);
      if (typed && contribution.kind === 'aggregator' && (dateOnlyClaim || uncorroboratedSunset)) {
        if (!aggregatorSunsets.has(record.modelId)) {
          aggregatorSunsets.set(record.modelId, {
            modelId: record.modelId,
            source: contribution.name,
            lifecycle: { ...lifecycle },
          });
        }
        return withoutLifecycle(record);
      }
      if (typed) return record;
      // Dates with no status are an announcement, and a parsed page announcing
      // one is not a signal: only a stated status moves a model.
      if (lifecycle.status === undefined) return withoutLifecycle(record);
      const stated: NonNullable<ModelRecord['lifecycle']> = { ...lifecycle, status: lifecycle.status };

      // A dropped parser never reaches here (returned above). A provider's own page agrees with
      // a typed feed only when one of its dates matches a typed date; an aggregator's page never qualifies.
      const typedDates = typedDateAnnouncements.get(record.modelId);
      const typedDateAgrees =
        typedDates !== undefined &&
        [stated.deprecationDate, stated.retirementDate].some(date => date !== undefined && typedDates.has(date));
      const terminal = TERMINAL_STATUSES.has(stated.status);
      const corroboration: DocsLifecycleSignal['corroboration'] =
        terminal && typedSunsets.has(record.modelId)
          ? 'typed-sunset'
          : terminal && contribution.kind === 'provider' && typedDateAgrees
            ? 'provider-date'
            : undefined;
      const corroborated = corroboration !== undefined;
      // First writer wins, same precedence the field overlay uses - except over an uncorroborated
      // entry: this record's lifecycle reaches the catalog, so the hold in planLifecycle must see why.
      if (!docs.has(record.modelId) || (corroborated && !docs.get(record.modelId)?.corroborated)) {
        docs.set(record.modelId, {
          modelId: record.modelId,
          source: contribution.name,
          lifecycle: stated,
          corroborated,
          corroboration,
        });
      }
      // Corroborated docs stay because they carry the precise dates a typed feed
      // rarely publishes; only replacedBy is withheld for the remap gate.
      return corroborated
        ? { ...record, patch: { ...record.patch, lifecycle: omit(stated, 'replacedBy') } }
        : withoutLifecycle(record);
    }),
  }));

  return { contributions: sanitized, docs, providerUndated, aggregatorSunsets };
}

export interface ParserRowShift {
  source: string;
  parser: string;
  previous: number;
  current: number;
}

/**
 * Parsers whose row count moved past the tolerance since that source's last
 * successful run. Measured with relativeGap, the same scale-invariant distance
 * the price band uses, so "20%" means one thing across this service. No previous
 * count is no comparison: a first run cannot alarm about a move it never saw.
 */
export function detectParserRowShifts(
  current: ReadonlyMap<string, Record<string, number>>,
  previous: ReadonlyMap<string, Record<string, number>>
): ParserRowShift[] {
  const shifts: ParserRowShift[] = [];
  for (const [source, counts] of current) {
    const before = previous.get(source);
    if (!before) continue;
    for (const [parser, count] of Object.entries(counts)) {
      const was = before[parser];
      if (typeof was !== 'number' || relativeGap(count, was) <= DOCS_PARSER_SHIFT_TOLERANCE) continue;
      shifts.push({ source, parser, previous: was, current: count });
    }
  }
  return shifts.sort((a, b) => a.source.localeCompare(b.source) || a.parser.localeCompare(b.parser));
}

/**
 * Providers whose listing came back materially shorter than last run's.
 *
 * detectParserRowShifts only guards `parserRows`, which the scraped-page parsers
 * populate; a provider API answering 200 with a short list has nothing watching
 * it. That matters because a listing is what claims authority over a backend,
 * and three short runs spanning 48h graduate every unlisted model to deprecated.
 * A source named here keeps its enrichment and loses only its absence authority,
 * which degrades the run to "no new information" rather than failing it.
 */
export function detectListingShrink(
  current: ReadonlyMap<string, number>,
  previous: ReadonlyMap<string, number>
): string[] {
  const shrunk: string[] = [];
  for (const [source, count] of current) {
    const was = previous.get(source);
    // Below the floor one model leaving already exceeds the tolerance, so the
    // ratio carries no signal and every legitimate removal would read as a
    // truncated listing.
    if (was === undefined || was < MIN_LISTING_FOR_SHRINK_CHECK || count >= was) continue;
    if (relativeGap(count, was) <= DOCS_PARSER_SHIFT_TOLERANCE) continue;
    shrunk.push(source);
  }
  return shrunk.sort();
}

/** Why a computed successor was not written. Each clause is verified on its own (sec 8). */
export type RemapBlocker =
  'unknown-model' | 'not-active' | 'different-backend' | 'cost-not-lower' | 'cost-unverifiable' | 'deprecating-too';

const BLOCKER_TEXT: Readonly<Record<RemapBlocker, string>> = {
  'unknown-model': 'the catalog holds no such model',
  'not-active': 'it is not active',
  'different-backend': 'it is served by another backend',
  'cost-not-lower': 'it costs more than the model it would replace',
  'cost-unverifiable': 'one of the two has no per-token price in force, so the cost clause cannot be verified',
  'deprecating-too': 'it is itself deprecated',
};

export interface LifecyclePlanInput {
  /** This run's catalog plan. Its rows come back with any applied remap folded in. */
  catalogPlan: CatalogWritePlan;
  /** Belief per model from the NON-operator rows in force, as planCatalogWrites took it. */
  base: ReadonlyMap<string, ResolvedCatalogRecord>;
  /**
   * Belief per model from EVERY row in force, operator rows included. The remap
   * constraints and the docs-redundancy check read THIS view: an operator who
   * deprecated a model has ruled it out as a successor, and a lifecycle an
   * operator already recorded is not a queue item. Absent means the base view,
   * which is what it resolves to on a deployment with no operator rows.
   */
  resolvedInForce?: ReadonlyMap<string, ResolvedCatalogRecord>;
  /** Docs signals from planLifecycleSignals, keyed by model. */
  docs: ReadonlyMap<string, DocsLifecycleSignal>;
  /** Uncorroborated aggregator sunsets from planLifecycleSignals, keyed by model. */
  aggregatorSunsets?: ReadonlyMap<string, AggregatorSunsetSignal>;
  /** planAbsence's missed ids: the only models the absence protocol can graduate. */
  missed: readonly string[];
  /**
   * Absence bookkeeping as it stood BEFORE this run's miss was applied. THE
   * ORDERING INVARIANT: this planner adds this run's miss itself, so the caller
   * must read the counters before applyAbsence increments them. That is what
   * makes report mode (which never applies a miss) and write mode decide the
   * same thing on the same evidence.
   */
  statesBeforeRun: ReadonlyMap<string, IModelDiscoveryState>;
  /** Per-token rates in force, the comparable cost the remap constraint reads. */
  ratesInForce: ReadonlyMap<string, PerTokenRates>;
  /**
   * Groups the discovery row in force claims, per model. A graduation row
   * SUPERSEDES that row - rowsInForce keeps one non-operator row per (modelId,
   * source) - so it re-claims what it replaces. Claiming only {lifecycle} would
   * leave the model's identity with no row behind it and drop it from the merge.
   * Absent for a model whose only row is the seed, which keeps backing it.
   */
  priorDiscoveryGroups?: ReadonlyMap<string, readonly FieldGroup[]>;
  /**
   * Contributors on that same superseded row, per model, kept by the graduation row it replaces.
   * Blanket-crediting `discovery` would tell the read path discovery invented a disable a provider
   * declared; the `availability` credit is the one the read path interprets.
   */
  priorContributors?: ReadonlyMap<string, readonly ICatalogContributor[]>;
  /**
   * The resolver's static map and overlay (resolveSuccessorChain), used only to decide whether
   * hiding a provider-page sunset is safe. Absent reads as no successor known, the fail-closed reading.
   */
  knownSuccessor?: (modelId: string) => string | undefined;
  autoRemap: DiscoveryAutoRemapPolicy;
  operatorOwnedModelIds: ReadonlySet<string>;
  /** Every id the static adapter tables ship; an alias among them is curated, never a duplicate. */
  staticModelIds?: ReadonlySet<string>;
  /** Graduations this run undoes; `base` and the prior maps must already hold their recovered rows. */
  absenceRecoveries?: readonly AbsenceRecovery[];
  runStartedAt: Date;
  runId?: string;
}

export interface LifecyclePlan {
  /** The run's final append list: the catalog plan's rows plus the absence graduations. */
  rows: IModelCatalogRowInput[];
  /** Index-aligned with `rows`, same contract as CatalogWritePlan. */
  diff: CatalogDiffEntry[];
  dropped: DroppedSourceRecord[];
  transitions: LifecycleTransition[];
  /** Date moves with no status transition behind them; see LifecycleDateChange. */
  dateChanges: LifecycleDateChange[];
  suggestions: LifecycleSuggestion[];
  /** Models the absence protocol graduated; in report mode, the ones it would have. */
  wouldDeprecate: string[];
}

/** LifecyclePlanInput with the operator-inclusive view resolved, as the helpers read it. */
type PlanContext = LifecyclePlanInput & { resolvedInForce: ReadonlyMap<string, ResolvedCatalogRecord> };

/** One model's lifecycle move before the remap decision has been made about it. */
interface PendingTransition {
  modelId: string;
  from?: string;
  to: string;
  signal: LifecycleSignalKind;
  lifecycle: NonNullable<ModelRecord['lifecycle']>;
  /** Set for an absence graduation: the whole record its row would carry. */
  record?: ModelRecord;
}

/**
 * The lifecycle half of a run: which models sunset, which successor each one
 * gets, and everything discovery believes but is not allowed to write.
 *
 * Computed identically in both modes - report mode is the caller declining to
 * persist it. Diff-based like the planners it composes: a model already settled
 * as deprecated produces no second row, so a permanently missing model costs one
 * append and then nothing.
 */
export function planLifecycle(plannerInput: LifecyclePlanInput): LifecyclePlan {
  const input: PlanContext = { ...plannerInput, resolvedInForce: plannerInput.resolvedInForce ?? plannerInput.base };
  const dropped: DroppedSourceRecord[] = [];
  const typed = typedSignals(input.catalogPlan, input.base);
  const graduated = absenceGraduations(input, dropped);
  const pending = [...typed.transitions, ...graduated];

  // Nothing this run is retiring may be proposed as somebody else's successor.
  const sunsetting = new Set(pending.map(entry => entry.modelId));

  const transitions: LifecycleTransition[] = [];
  const suggestions: LifecycleSuggestion[] = [];
  const applied = new Map<string, string>();
  const held = new Set<string>();

  for (const entry of pending) {
    const remap = TERMINAL_STATUSES.has(entry.to) ? planRemap(entry, input, sunsetting) : undefined;
    const autoApplied = remap !== undefined && remap.blockers.length === 0 && input.autoRemap === 'apply';
    const docsSignal = input.docs.get(entry.modelId);
    if (docsSignal?.corroboration === 'provider-date' && TERMINAL_STATUSES.has(entry.to) && !autoApplied) {
      const successor = providerDateSuccessor(entry.modelId, input, sunsetting);
      if (!successor) {
        held.add(entry.modelId);
        suggestions.push(heldSuggestion(entry.modelId, entry.to, entry.lifecycle, remap?.candidate, docsSignal.source));
        continue;
      }
      // The written row wins the lifecycle group and foldLifecycle keeps only the winner's
      // replacedBy, so an in-force successor this decision leaned on has to be restated.
      if (successor.carry) applied.set(entry.modelId, successor.carry);
    }
    if (remap && autoApplied) applied.set(entry.modelId, remap.candidate);
    else if (remap) {
      suggestions.push({
        modelId: entry.modelId,
        replacedBy: remap.candidate,
        source: suggestionSource(entry, remap, input),
        detail: describeRemap(remap, entry.modelId, input.autoRemap),
      });
    }

    transitions.push({
      modelId: entry.modelId,
      from: entry.from,
      to: entry.to,
      signal: entry.signal,
      deprecationDate: entry.lifecycle.deprecationDate,
      retirementDate: entry.lifecycle.retirementDate,
      replacedBy: applied.get(entry.modelId),
      autoApplied,
    });
  }

  // A date move on a model already in a sunset status hides it just the same.
  const dateChanges: LifecycleDateChange[] = [];
  for (const change of typed.dateChanges) {
    const docsSignal = input.docs.get(change.modelId);
    const hides = TERMINAL_STATUSES.has(change.status) && docsSignal?.corroboration === 'provider-date';
    const successor = hides ? providerDateSuccessor(change.modelId, input, sunsetting) : undefined;
    if (hides && !successor) {
      held.add(change.modelId);
      suggestions.push(heldSuggestion(change.modelId, change.status, change, undefined, docsSignal.source));
      continue;
    }
    if (successor?.carry) applied.set(change.modelId, successor.carry);
    dateChanges.push(change);
  }

  for (const signal of docsSuggestions(input, sunsetting)) suggestions.push(signal);
  for (const signal of aggregatorSuggestions(input, sunsetting)) suggestions.push(signal);
  // Last, so a provider's or aggregator's own word on a model keeps its one queue slot.
  const suggested = new Set(suggestions.map(suggestion => suggestion.modelId));
  for (const signal of snapshotAliasSuggestions(input, sunsetting)) {
    if (!suggested.has(signal.modelId)) suggestions.push(signal);
  }

  const rows: IModelCatalogRowInput[] = [];
  const diff: CatalogDiffEntry[] = [];
  input.catalogPlan.rows.forEach((row, index) => {
    const entry = input.catalogPlan.diff[index];
    if (row.source === 'discovery' && held.has(row.modelId)) {
      const changedKeys = entry.changedKeys.filter(key => key !== 'lifecycle');
      // rowsInForce keeps one discovery row per model, so an append here supersedes the one in
      // force: with nothing else to move, appending would only drop the lifecycle it carries.
      if (changedKeys.length === 0) return;
      const kept = heldRow(row, input);
      if (kept.ownedGroups.length === 0) return;
      rows.push(kept);
      diff.push({ ...entry, ownedGroups: kept.ownedGroups, changedKeys });
      return;
    }
    const replacedBy = applied.get(row.modelId);
    rows.push(
      replacedBy && row.source === 'discovery' && row.patch.lifecycle
        ? { ...row, patch: { ...row.patch, lifecycle: { ...row.patch.lifecycle, replacedBy } } }
        : row
    );
    diff.push(entry);
  });

  // A graduation and a catalog row for the same model carry the same
  // effectiveFrom, and (modelId, effectiveFrom) is unique - appending both drops
  // the second silently while the report claims both landed. Reachable whenever
  // an aggregator still reports a model its provider stopped listing, so the
  // graduation folds into the planned row instead of racing it.
  const plannedRowFor = new Map(rows.map((row, index) => [row.modelId, index] as const));

  const recoveryNote = `${ABSENCE_RECOVERY_NOTE_PREFIX}${input.runStartedAt.toISOString()}`;
  for (const recovery of input.absenceRecoveries ?? []) {
    const planned = plannedRowFor.get(recovery.modelId);
    const row = planned === undefined ? undefined : rows[planned];
    // Planned against the recovered row, so it already carries the restored lifecycle.
    if (planned !== undefined && row?.source === 'discovery') {
      rows[planned] = { ...row, note: `${row.note}+${recoveryNote}` };
      diff[planned] = {
        ...diff[planned],
        changedKeys: [...new Set([...diff[planned].changedKeys, 'lifecycle'])].sort(),
      };
      continue;
    }
    const parsed = ModelCatalogRowInput.safeParse({
      modelId: recovery.modelId,
      source: 'discovery',
      patch: recovery.row.patch,
      ownedGroups: recovery.row.ownedGroups.filter(isFieldGroup),
      effectiveFrom: input.runStartedAt,
      contributors: recovery.row.contributors?.filter(credit => isFieldGroup(credit.group)),
      note: recoveryNote,
      runId: input.runId,
    });
    if (!parsed.success) {
      dropped.push({
        source: ABSENCE_SOURCE,
        modelId: recovery.modelId,
        reason: `absence recovery failed the append schema: ${describeSchemaIssues(parsed.error)}`,
      });
      continue;
    }
    rows.push(parsed.data);
    diff.push({
      modelId: recovery.modelId,
      kind: 'updated',
      ownedGroups: parsed.data.ownedGroups,
      changedKeys: ['lifecycle'],
      lifecycleStatus: statusOf(input.base.get(recovery.modelId)) ?? 'discovered',
      promoted: false,
      blockedBy: [],
      operatorOwned: input.operatorOwnedModelIds.has(recovery.modelId),
    });
  }

  for (const entry of graduated) {
    if (!entry.record) continue;
    const replacedBy = applied.get(entry.modelId);
    const lifecycle = replacedBy ? { ...entry.lifecycle, replacedBy } : entry.lifecycle;
    const record = { ...entry.record, lifecycle };
    const ownedGroups = groupsFor(record, input.priorDiscoveryGroups?.get(entry.modelId));
    const planned = plannedRowFor.get(entry.modelId);

    const row = planned === undefined ? undefined : rows[planned];
    if (planned !== undefined && row?.source === 'discovery') {
      const sourceSunset = reportsSunset(row.patch.lifecycle, input.runStartedAt.toISOString().slice(0, 10));
      const merged = { ...row.patch, lifecycle };
      const claimed = claimedGroups(merged, new Set<FieldGroup>([...row.ownedGroups, 'lifecycle']), undefined);
      rows[planned] = {
        ...row,
        patch: merged,
        ownedGroups: claimed,
        contributors: claimed.map(group => {
          const held = row.contributors?.find(entry => entry.group === group);
          if (group === 'lifecycle') {
            // A sunset the folded row already reports keeps its source's credit, so recovery leaves it alone.
            return sourceSunset && held ? held : { group, source: ABSENCE_SOURCE };
          }
          return held ?? { group, source: DISCOVERY_CONTRIBUTOR };
        }),
        note: `${row.note}+${ABSENCE_NOTE_PREFIX}${input.runStartedAt.toISOString()}`,
      };
      diff[planned] = {
        ...diff[planned],
        ownedGroups: rows[planned].ownedGroups,
        changedKeys: [...new Set([...diff[planned].changedKeys, 'lifecycle'])].sort(),
        lifecycleStatus: lifecycle.status,
      };
      continue;
    }

    rows.push({
      modelId: entry.modelId,
      source: 'discovery',
      patch: record,
      ownedGroups,
      effectiveFrom: input.runStartedAt,
      // The same rule the folded branch applies: a group the superseded row already carried keeps
      // the source credited for it, and the lifecycle this row moves is credited to absence.
      contributors: ownedGroups.map(group =>
        group === 'lifecycle'
          ? { group, source: ABSENCE_SOURCE }
          : (input.priorContributors?.get(entry.modelId)?.find(credit => credit.group === group) ?? {
              group,
              source: DISCOVERY_CONTRIBUTOR,
            })
      ),
      note: `${ABSENCE_NOTE_PREFIX}${input.runStartedAt.toISOString()}`,
      runId: input.runId,
    });
    diff.push({
      modelId: entry.modelId,
      kind: 'updated',
      ownedGroups,
      // The other groups are restated, not changed: this row exists to move one key.
      changedKeys: ['lifecycle'],
      lifecycleStatus: lifecycle.status,
      promoted: false,
      blockedBy: [],
      operatorOwned: input.operatorOwnedModelIds.has(entry.modelId),
    });
  }

  return {
    rows,
    diff,
    dropped,
    transitions,
    dateChanges,
    suggestions,
    wouldDeprecate: graduated.map(entry => entry.modelId),
  };
}

/** A successor-chain resolver as LifecyclePlanInput.knownSuccessor reads it: resolving to itself is no successor. */
export const knownSuccessorFrom =
  (resolve: (modelId: string) => string) =>
  (modelId: string): string | undefined => {
    const next = resolve(modelId);
    return next === modelId ? undefined : next;
  };

/**
 * Whether a pinned session would have somewhere to go if a provider-page sunset hid this model:
 * the static resolver maps it, or the in-force lifecycle names a live successor. `carry` is set
 * for the second case only, the replacedBy the written row must restate.
 */
function providerDateSuccessor(
  modelId: string,
  input: PlanContext,
  sunsetting: ReadonlySet<string>
): { carry?: string } | undefined {
  if (input.knownSuccessor?.(modelId) !== undefined) return {};
  const replacedBy = lifecycleOf(input.resolvedInForce.get(modelId))?.replacedBy;
  if (replacedBy === undefined || replacedBy === modelId || sunsetting.has(replacedBy)) return undefined;
  const target = input.resolvedInForce.get(replacedBy);
  return target && !isTerminal(target) ? { carry: replacedBy } : undefined;
}

function heldSuggestion(
  modelId: string,
  status: string,
  dates: { deprecationDate?: string; retirementDate?: string },
  replacedBy: string | undefined,
  source: string
): LifecycleSuggestion {
  return {
    modelId,
    status,
    deprecationDate: dates.deprecationDate,
    retirementDate: dates.retirementDate,
    replacedBy,
    source,
    detail:
      `${source} documents this model as ${status}` +
      `${dates.retirementDate ? ` (retirement ${dates.retirementDate})` : ''}; ` +
      'held, no successor resolves: set modelDiscoveryAutoRemap to apply or map it',
  };
}

type SnapshotRowInput = Extract<IModelCatalogRowInput, { source: 'seed' | 'discovery' }>;

/**
 * A held model's planned row with this run's lifecycle claim taken back out. The row supersedes
 * the discovery row in force, so where that row carried the lifecycle group the in-force lifecycle
 * is restated; otherwise the group stays with whichever row already backs it.
 */
function heldRow(row: SnapshotRowInput, input: PlanContext): SnapshotRowInput {
  const withoutClaim: SnapshotRowInput = {
    ...row,
    patch: omit(row.patch, 'lifecycle'),
    ownedGroups: row.ownedGroups.filter(group => group !== 'lifecycle'),
    contributors: row.contributors?.filter(credit => credit.group !== 'lifecycle'),
  };
  if (input.priorDiscoveryGroups?.get(row.modelId)?.includes('lifecycle') !== true) return withoutClaim;
  const restated = ModelRecordWrite.safeParse({
    ...withoutClaim.patch,
    lifecycle: input.base.get(row.modelId)?.record.lifecycle,
  });
  if (!restated.success || !restated.data.lifecycle) return withoutClaim;
  const priorCredit = input.priorContributors?.get(row.modelId)?.find(credit => credit.group === 'lifecycle');
  return {
    ...withoutClaim,
    patch: { ...withoutClaim.patch, lifecycle: restated.data.lifecycle },
    ownedGroups: [...withoutClaim.ownedGroups, 'lifecycle'],
    contributors: [
      ...(withoutClaim.contributors ?? []),
      priorCredit ?? { group: 'lifecycle', source: DISCOVERY_CONTRIBUTOR },
    ],
  };
}

/**
 * What the queue credits for raising the item. A graduation belongs to the
 * absence protocol whoever named the successor - the operator is being asked
 * about a model that vanished - and the detail line says how it was picked.
 */
function suggestionSource(entry: PendingTransition, remap: RemapDecision, input: PlanContext): string {
  if (entry.signal === 'absence') return ABSENCE_SOURCE;
  return remap.origin === 'declared' ? (input.docs.get(entry.modelId)?.source ?? HEURISTIC_SOURCE) : HEURISTIC_SOURCE;
}

/**
 * Lifecycle moves the catalog plan already carries. Read off the planned rows
 * rather than recomputed from the sources, so the report can never name a change
 * the run would not actually append.
 */
function typedSignals(
  plan: CatalogWritePlan,
  base: ReadonlyMap<string, ResolvedCatalogRecord>
): { transitions: PendingTransition[]; dateChanges: LifecycleDateChange[] } {
  const transitions: PendingTransition[] = [];
  const dateChanges: LifecycleDateChange[] = [];

  for (const row of plan.rows) {
    if (row.source !== 'discovery') continue;
    const lifecycle = row.patch.lifecycle;
    if (!lifecycle) continue;
    const held = lifecycleOf(base.get(row.modelId));
    const from = held?.status;

    if (LIFECYCLE_SUNSET_STATUSES.has(lifecycle.status) && from !== lifecycle.status) {
      transitions.push({ modelId: row.modelId, from, to: lifecycle.status, signal: 'typed', lifecycle });
      continue;
    }
    // No transition, but a date the catalog did not carry IS a delayed hide: the
    // picker drops the model the day it passes, so it has to reach the report.
    if (sameDates(held, lifecycle)) continue;
    dateChanges.push({
      modelId: row.modelId,
      status: lifecycle.status,
      signal: 'typed',
      previousDeprecationDate: held?.deprecationDate,
      deprecationDate: lifecycle.deprecationDate,
      previousRetirementDate: held?.retirementDate,
      retirementDate: lifecycle.retirementDate,
    });
  }

  return { transitions, dateChanges };
}

const sameDates = (held: HeldLifecycle | undefined, next: NonNullable<ModelRecord['lifecycle']>): boolean =>
  (held?.deprecationDate ?? null) === (next.deprecationDate ?? null) &&
  (held?.retirementDate ?? null) === (next.retirementDate ?? null);

function absenceGraduations(input: PlanContext, dropped: DroppedSourceRecord[]): PendingTransition[] {
  const graduated: PendingTransition[] = [];
  const deprecationDate = input.runStartedAt.toISOString().slice(0, 10);

  for (const modelId of input.missed) {
    const existing = input.base.get(modelId);
    if (!existing) continue;
    const from = statusOf(existing);
    if (from && TERMINAL_STATUSES.has(from)) continue;

    const state = input.statesBeforeRun.get(modelId);
    // This run's miss is the +1 the caller has not applied yet, and with no state
    // row at all it is also the miss that starts the streak.
    const misses = (state?.missCount ?? 0) + 1;
    const streakFrom = state?.firstMissAt ?? input.runStartedAt;
    if (misses < ABSENCE_MISS_THRESHOLD) continue;
    if (input.runStartedAt.getTime() - streakFrom.getTime() < ABSENCE_MIN_STREAK_MS) continue;

    const lifecycle = { status: 'deprecated' as const, deprecationDate };
    const parsed = ModelRecordWrite.safeParse({ ...existing.record, lifecycle });
    if (!parsed.success) {
      dropped.push({
        source: ABSENCE_SOURCE,
        modelId,
        reason: `absence graduation failed the append schema: ${describeSchemaIssues(parsed.error)}`,
      });
      continue;
    }
    graduated.push({ modelId, from, to: 'deprecated', signal: 'absence', lifecycle, record: parsed.data });
  }

  return graduated;
}

interface RemapDecision {
  candidate: string;
  origin: 'declared' | 'heuristic';
  blockers: RemapBlocker[];
}

/**
 * The successor for a model this run retires: the provider's own advice when
 * there is any, else the family heuristic. Even an uncorroborated docs page may
 * name one - suggesting a replacement is exactly what a docs signal is allowed
 * to do; the constraints below decide whether it may be written.
 */
function planRemap(
  entry: PendingTransition,
  input: PlanContext,
  sunsetting: ReadonlySet<string>
): RemapDecision | undefined {
  const declared = input.docs.get(entry.modelId)?.lifecycle.replacedBy;
  const candidate = declared ?? heuristicSuccessor(entry.modelId, input, sunsetting);
  if (!candidate) return undefined;
  return {
    candidate,
    origin: declared ? 'declared' : 'heuristic',
    blockers: verifyReplacement(candidate, entry.modelId, { ...input, sunsetting }),
  };
}

/** What the sec 8 remap constraints read; the run's plan context satisfies it structurally. */
export interface ReplacementConstraintInput {
  /** Belief per model from EVERY row in force, operator rows included. */
  resolvedInForce: ReadonlyMap<string, ResolvedCatalogRecord>;
  /** Per-token rates in force, the comparable cost the cost clause reads. */
  ratesInForce: ReadonlyMap<string, PerTokenRates>;
  /** Models already on their way out this run; none of them may be a successor. */
  sunsetting?: ReadonlySet<string>;
}

/**
 * The sec 8 auto-remap constraints, each checked independently so the failure
 * report names every clause the candidate missed rather than the first one.
 *
 * Exported because the admin accept path applies the same clauses: the value an
 * operator confirms is usually the one upstream's docs suggested, and the two
 * paths disagreeing on what is acceptable is how a bad successor gets in through
 * the side door as a sovereign operator row.
 */
export function verifyReplacement(
  candidateId: string,
  modelId: string,
  input: ReplacementConstraintInput
): RemapBlocker[] {
  if (candidateId === modelId) return ['deprecating-too'];
  const candidate = input.resolvedInForce.get(candidateId);
  // Nothing else can be read off a model the catalog does not hold, and an
  // unverifiable clause is a failed clause.
  if (!candidate) return ['unknown-model'];

  const blockers: RemapBlocker[] = [];
  if (statusOf(candidate) !== 'active') blockers.push('not-active');
  if (backendOf(candidate) !== backendOf(input.resolvedInForce.get(modelId))) blockers.push('different-backend');
  if (input.sunsetting?.has(candidateId)) blockers.push('deprecating-too');
  const cost = costClause(candidateId, modelId, input.ratesInForce);
  if (cost) blockers.push(cost);
  return blockers;
}

/** Blocker codes as the sentence fragments the run report and the admin UI both show. */
export const describeBlockers = (blockers: readonly RemapBlocker[]): string[] =>
  blockers.map(blocker => BLOCKER_TEXT[blocker]);

/**
 * The cost clause: the replacement may not raise the bill. A missing row on
 * either side fails it too - unverifiable is not verified - and is reported
 * separately, because "we cannot tell" is a different work item from "it is
 * more expensive".
 */
function costClause(
  candidateId: string,
  modelId: string,
  ratesInForce: ReadonlyMap<string, PerTokenRates>
): RemapBlocker | null {
  const replacement = ratesInForce.get(candidateId);
  const current = ratesInForce.get(modelId);
  if (!replacement || !current) return 'cost-unverifiable';
  return replacement.input <= current.input && replacement.output <= current.output ? null : 'cost-not-lower';
}

/**
 * Same backend, same model type, active, and sharing the leading family words of
 * the deprecated id once versions and dates come off - which is what makes
 * `claude-3-opus` and `claude-opus-4-5` both read as claude/opus. Longest shared
 * family wins, then the nearest rank, then the id, so a run is reproducible.
 */
function heuristicSuccessor(modelId: string, input: PlanContext, sunsetting: ReadonlySet<string>): string | undefined {
  const target = input.resolvedInForce.get(modelId);
  if (!target) return undefined;
  const segments = familySegments(modelId);
  // The vendor word alone ('gpt', 'grok', 'gemini') is not a family: matching on it alone named gpt-4.1 as the
  // successor of every Codex model. A one-word family ('gpt-5' -> 'gpt') still matches on that word.
  const minimumShared = Math.min(2, segments.length);
  const backend = backendOf(target);
  const type = target.record.type;
  const rank = numberOf(target.record.rank);

  let best: { id: string; shared: number; distance: number } | undefined;
  for (const [candidateId, candidate] of input.resolvedInForce) {
    if (candidateId === modelId || sunsetting.has(candidateId)) continue;
    if (statusOf(candidate) !== 'active') continue;
    if (backendOf(candidate) !== backend || candidate.record.type !== type) continue;

    const shared = sharedSegments(segments, familySegments(candidateId));
    if (shared === 0 || shared < minimumShared) continue;
    const candidateRank = numberOf(candidate.record.rank);
    const distance =
      rank !== undefined && candidateRank !== undefined ? Math.abs(candidateRank - rank) : Number.POSITIVE_INFINITY;

    const better =
      !best ||
      shared > best.shared ||
      (shared === best.shared && (distance < best.distance || (distance === best.distance && candidateId < best.id)));
    if (better) best = { id: candidateId, shared, distance };
  }

  return best?.id;
}

/**
 * Docs signals nothing acted on. They are the queue item sec 5.10 asks for: the
 * page says a model is going away, no typed feed agrees, so an operator decides.
 */
function docsSuggestions(input: PlanContext, sunsetting: ReadonlySet<string>): LifecycleSuggestion[] {
  const suggestions: LifecycleSuggestion[] = [];
  for (const signal of input.docs.values()) {
    if (signal.corroborated || sunsetting.has(signal.modelId)) continue;
    // Every sunset status, 'legacy' included: a docs row nothing corroborates is
    // a queue item, and a legacy one that raised nothing simply vanished.
    if (!LIFECYCLE_SUNSET_STATUSES.has(signal.lifecycle.status)) continue;
    const existing = input.resolvedInForce.get(signal.modelId);
    // A model the catalog does not hold has no lifecycle to move, and one the
    // catalog already agrees with would re-queue the same item every run.
    if (!existing || agreesWith(existing, signal.lifecycle)) continue;

    suggestions.push({
      modelId: signal.modelId,
      status: signal.lifecycle.status,
      deprecationDate: signal.lifecycle.deprecationDate,
      retirementDate: signal.lifecycle.retirementDate,
      replacedBy: signal.lifecycle.replacedBy,
      source: signal.source,
      detail:
        `${signal.source} documents this model as ${signal.lifecycle.status}` +
        `${signal.lifecycle.retirementDate ? ` (retirement ${signal.lifecycle.retirementDate})` : ''}; ` +
        'no typed feed corroborates it (a typed sunset, or a matching typed date for a provider page), so a parsed page alone may not hide the model',
    });
  }
  return suggestions;
}

/** Aggregator claims withheld by planLifecycleSignals, including delayed picker hides. */
function aggregatorSuggestions(input: PlanContext, sunsetting: ReadonlySet<string>): LifecycleSuggestion[] {
  const suggestions: LifecycleSuggestion[] = [];
  for (const signal of input.aggregatorSunsets?.values() ?? []) {
    if (sunsetting.has(signal.modelId)) continue;
    const existing = input.resolvedInForce.get(signal.modelId);
    if (!existing || matchesLifecycleClaim(existing, signal.lifecycle)) continue;

    suggestions.push({
      modelId: signal.modelId,
      // A date-only claim must say 'active' outright: a model with no held
      // lifecycle would otherwise default to 'deprecated' on accept, hiding it now.
      status: signal.lifecycle.status ?? lifecycleOf(existing)?.status ?? 'active',
      deprecationDate: signal.lifecycle.deprecationDate,
      retirementDate: signal.lifecycle.retirementDate,
      replacedBy: signal.lifecycle.replacedBy,
      source: signal.source,
      detail:
        signal.lifecycle.status === undefined || !LIFECYCLE_SUNSET_STATUSES.has(signal.lifecycle.status)
          ? `${signal.source} announces lifecycle dates without a sunset status; an aggregator date alone may not hide the model`
          : `${signal.source} reports this model as ${signal.lifecycle.status}; ` +
            'no provider and no second aggregator corroborates it, so one aggregator alone may not hide the model',
    });
  }
  return suggestions;
}

/**
 * Catalog aliases listed next to their own dated snapshot ("gpt-4.1" beside
 * "gpt-4.1-2025-04-14"), which read as the same model twice. Always a queue item,
 * never a transition, whatever modelDiscoveryAutoRemap says: a sunset catalog-only
 * row drops out of the merged list, so writing the status without the successor
 * would fail every request pinned to the alias. Accepting writes both in one row.
 *
 * Only an active snapshot is a successor. One that is itself sunset (o3, o4-mini)
 * would hand the pin to a hidden model, so that alias is left for an operator.
 */
function snapshotAliasSuggestions(input: PlanContext, sunsetting: ReadonlySet<string>): LifecycleSuggestion[] {
  // The newest active snapshot per alias; YYYY-MM-DD compares as a string.
  const snapshotOf = new Map<string, string>();
  for (const [modelId, resolved] of input.resolvedInForce) {
    const alias = snapshotAliasOf(modelId);
    if (!alias || statusOf(resolved) !== 'active' || sunsetting.has(modelId)) continue;
    const held = snapshotOf.get(alias);
    if (!held || modelId > held) snapshotOf.set(alias, modelId);
  }

  const suggestions: LifecycleSuggestion[] = [];
  for (const [alias, snapshot] of snapshotOf) {
    const existing = input.resolvedInForce.get(alias);
    if (!existing || statusOf(existing) !== 'active' || sunsetting.has(alias)) continue;
    if (input.staticModelIds?.has(alias)) continue;
    if (backendOf(existing) !== backendOf(input.resolvedInForce.get(snapshot))) continue;

    suggestions.push({
      modelId: alias,
      status: 'deprecated',
      replacedBy: snapshot,
      source: SNAPSHOT_ALIAS_SOURCE,
      detail:
        `${alias} is the alias of ${snapshot}, which the catalog also lists, so the picker shows the model twice; ` +
        `accepting hides ${alias} and moves requests pinned to it onto ${snapshot}`,
    });
  }
  return suggestions;
}

function matchesLifecycleClaim(
  resolved: ResolvedCatalogRecord,
  lifecycle: AggregatorSunsetSignal['lifecycle']
): boolean {
  const held = lifecycleOf(resolved);
  return (['status', 'deprecationDate', 'retirementDate'] as const).every(
    field => lifecycle[field] === undefined || held?.[field] === lifecycle[field]
  );
}

function describeRemap(remap: RemapDecision, modelId: string, autoRemap: DiscoveryAutoRemapPolicy): string {
  const origin = remap.origin === 'declared' ? 'the provider names' : 'the family heuristic picks';
  if (remap.blockers.length > 0) {
    return `${origin} ${remap.candidate} to replace ${modelId}, but ${remap.blockers.map(blocker => BLOCKER_TEXT[blocker]).join('; ')}`;
  }
  return `${origin} ${remap.candidate} to replace ${modelId} and it passes every constraint; modelDiscoveryAutoRemap is '${autoRemap}', so applying it is an admin decision`;
}

/** What a graduation row claims: lifecycle plus whatever the row it supersedes claimed. */
const groupsFor = (record: ModelRecord, prior: readonly FieldGroup[] | undefined): FieldGroup[] =>
  claimedGroups(record, LIFECYCLE_ONLY, prior);

const LIFECYCLE_ONLY: ReadonlySet<FieldGroup> = new Set<FieldGroup>(['lifecycle']);

const evidenceOf = (record: DiscoveredModel): LifecycleEvidence =>
  record.lifecycleEvidence === 'typed' ? 'typed' : 'docs';

const withoutLifecycle = (record: DiscoveredModel): DiscoveredModel => ({
  ...record,
  patch: omit(record.patch, 'lifecycle'),
});

/** Providers ahead of aggregators, registration order within a kind (catalogWrite's rule). */
const providersFirst = (contributions: readonly SourceContribution[]): SourceContribution[] =>
  [...contributions].sort((a, b) => (a.kind === 'provider' ? 0 : 1) - (b.kind === 'provider' ? 0 : 1));

/**
 * The family words of an id. Normalized through the aggregator normalizer (sec
 * 5.6) so region prefixes, trailing dates and -vN suffixes come off in exactly
 * one place in this repo; our own ids carry no aggregator namespace, so for them
 * that normalizer reduces to precisely the stripping a family key wants.
 */
const familySegments = (modelId: string): string[] =>
  normalizeAggregatorKey(modelId, 'modelsDev')
    .split(/[.\-_:/]+/)
    .filter(segment => segment.length > 0 && !VERSION_SEGMENT.test(segment));

function sharedSegments(a: readonly string[], b: readonly string[]): number {
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared += 1;
  return shared;
}

function agreesWith(resolved: ResolvedCatalogRecord, lifecycle: NonNullable<ModelRecord['lifecycle']>): boolean {
  const held = lifecycleOf(resolved);
  return (
    held?.status === lifecycle.status &&
    (held?.deprecationDate ?? null) === (lifecycle.deprecationDate ?? null) &&
    (held?.retirementDate ?? null) === (lifecycle.retirementDate ?? null)
  );
}

interface HeldLifecycle {
  status?: string;
  deprecationDate?: string;
  retirementDate?: string;
  replacedBy?: string;
}

/** lifecycle off a resolved record, which is unnarrowed by construction. */
function lifecycleOf(resolved: ResolvedCatalogRecord | undefined): HeldLifecycle | undefined {
  const lifecycle = resolved?.record.lifecycle;
  if (!lifecycle || typeof lifecycle !== 'object') return undefined;
  const held = lifecycle as Record<string, unknown>;
  return {
    status: stringOf(held.status),
    deprecationDate: stringOf(held.deprecationDate),
    retirementDate: stringOf(held.retirementDate),
    replacedBy: stringOf(held.replacedBy),
  };
}

const statusOf = (resolved: ResolvedCatalogRecord | undefined): string | undefined => lifecycleOf(resolved)?.status;

export const isTerminal = (resolved: ResolvedCatalogRecord | undefined): boolean =>
  TERMINAL_STATUSES.has(statusOf(resolved) ?? '');

const backendOf = (resolved: ResolvedCatalogRecord | undefined): string | undefined =>
  stringOf(resolved?.record.backend);

const stringOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
