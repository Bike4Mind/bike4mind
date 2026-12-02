import {
  API_SURFACE_KEYS,
  CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  FIELD_GROUPS,
  FIELD_GROUP_OF,
  LIFECYCLE_DATE_KEYS,
  LIFECYCLE_SUNSET_STATUSES,
  ModelBackend,
  ModelRecordWrite,
  groupsTouchedByPatch,
  isDiscoveryVerdict,
  inheritApiSurface,
  lifecycleStatusRank,
  parseClaudeModelId,
  seedApiSurface,
  seedDescribes,
  statedApiSurface,
  type AdapterFamily,
  type ApiSurface,
  type FieldGroup,
  type ICatalogContributor,
  type IModelCatalogRowInput,
  type ModelRecord,
  type ParsedClaudeModelId,
} from '@bike4mind/common';
import type { ResolvedCatalogRecord } from '@bike4mind/llm-adapters';
import isEqual from 'lodash/isEqual.js';
import omit from 'lodash/omit.js';
import {
  AWAITING_PRICE_REASON,
  evaluatePromotion,
  isDispatchBlocked,
  UNCORROBORATED_PRICE_REASON,
  type PromotionDecision,
} from './promotion';
import type {
  CatalogDiffEntry,
  DiscoveredPrice,
  DiscoveryAutoEnablePolicy,
  DiscoveryCredentials,
  DiscoverySourceKind,
  DispatchAnswer,
  DispatchResolver,
  DroppedSourceRecord,
  ProbedDispatchAnswer,
  SourceContribution,
} from './types';

/** Provenance marker for a group discovery derived rather than fetched. */
export const DISCOVERY_CONTRIBUTOR = 'discovery';

/**
 * Suggestion `source` for everything the K-miss protocol raised (lifecyclePlan.ts), successor included,
 * and the lifecycle credit on its graduation row, which later rows restating that lifecycle carry
 * forward. A source that reports a sunset of its own takes the credit (see planOne), and
 * absenceRecovery.ts reads that as a deprecation the source stands behind.
 */
export const ABSENCE_SOURCE = 'absence';

/**
 * A sunset status, or a deprecationDate that has arrived: the picker hides the model from that day
 * (isModelDeprecated, common/src/models.ts). A retirementDate alone hides nothing, so it does not count.
 */
export function reportsSunset(lifecycle: unknown, today: string): boolean {
  if (!isPlainObject(lifecycle)) return false;
  if (typeof lifecycle.status === 'string' && LIFECYCLE_SUNSET_STATUSES.has(lifecycle.status)) return true;
  return typeof lifecycle.deprecationDate === 'string' && lifecycle.deprecationDate <= today;
}

/**
 * Groups no feed may claim (sec 5.5 authority table). `dispatch` encodes how to
 * shape a request and `presentation` is editorial; a source that guesses either
 * mis-routes traffic or overwrites a human's copy, so contributions to them are
 * dropped rather than merged.
 */
const FEED_FORBIDDEN_GROUPS: readonly FieldGroup[] = ['dispatch', 'presentation'];

/**
 * The exceptions: a published fact, not copy. Claimed only for a model no seed row,
 * operator row or adapter literal presents (planOne), and seed outranks discovery
 * for that group at merge time (PRESENTATION_PRECEDENCE in llm-adapters mergeCatalog.ts).
 */
const FEED_CLAIMABLE_FIELDS: ReadonlySet<string> = new Set(['releaseDate']);

/** Two aggregators inside this band agree; beyond it neither is trusted (sec 8). */
export const PRICE_AGREEMENT_TOLERANCE = 0.1;

/**
 * "gpt-5.4-2026-03-05". Only the DASH-separated form: Anthropic's canonical ids
 * end in the compact one ("claude-sonnet-4-5-20250929"), and matching that would
 * refuse every Anthropic introduction there is.
 */
const DATED_SNAPSHOT_ID = /-\d{4}-\d{2}-\d{2}$/;

/**
 * May this id become a NEW catalog model? A dated snapshot is a pin of a model
 * that already has a row, and a fine-tune is nobody's product.
 *
 * The SIGHTING is still recorded first (planCatalogWrites): absence bookkeeping
 * counts a miss streak per id, so an id refused here but forgotten would read as
 * one the provider had stopped listing.
 */
export function isIntroducibleModelId(modelId: string): boolean {
  if (modelId.startsWith('ft:')) return false;
  return !DATED_SNAPSHOT_ID.test(modelId);
}

/** "gpt-4.1" for "gpt-4.1-2025-04-14"; undefined for an id that is not a dated snapshot. */
export const snapshotAliasOf = (modelId: string): string | undefined =>
  DATED_SNAPSHOT_ID.test(modelId) ? modelId.replace(DATED_SNAPSHOT_ID, '') : undefined;

/**
 * The ids that are a dated snapshot's alias ("gpt-4.1" for a held "gpt-4.1-2025-04-14").
 * Discovery must not introduce one: the read path matches rows to adapter literals by
 * exact id, so the alias would list as a second "GPT-4.1" next to the snapshot. Aliases
 * already in the catalog are retired through the queue instead (snapshotAliasSuggestions
 * in lifecyclePlan.ts). The set is deliberately backend-blind: unlike that suggestion, which
 * requires the alias and snapshot to share a backend, an introduction is refused whatever
 * backend holds the snapshot.
 */
export function datedSnapshotAliases(heldModelIds: Iterable<string>): Set<string> {
  const aliases = new Set<string>();
  for (const id of heldModelIds) {
    const alias = snapshotAliasOf(id);
    if (alias) aliases.add(alias);
  }
  return aliases;
}

/** Provenance for a dispatch field the resolver derived rather than a feed reporting it. */
export const DISPATCH_SEED_CONTRIBUTOR = 'seed';

/** Contributor for an apiSurface group copied from a sibling model: `sibling:<modelId>`. */
export const SIBLING_CONTRIBUTOR_PREFIX = 'sibling:';

export interface CatalogWriteInput {
  /**
   * This run's successful sources, in registration order. Sorted here so
   * precedence is decided in one place: provider records outrank aggregator
   * records for every field, and within a kind the registration order decides
   * (which is how models.dev stays ahead of litellm without being named).
   */
  contributions: readonly SourceContribution[];
  resolveDispatch?: DispatchResolver;
  /**
   * Dispatch groups this run VERIFIED by calling the model (see dispatchProbe.ts).
   * Beats resolveDispatch for the models it covers, and is what releases the
   * OpenAI tools pin below.
   */
  probedProfiles?: ReadonlyMap<string, ProbedDispatchAnswer>;
  /** Belief per model from the NON-operator rows in force. */
  base: ReadonlyMap<string, ResolvedCatalogRecord>;
  /**
   * Belief per model from every row in force, operator rows included. The sibling an apiSurface is
   * inherited from is chosen here, so an operator's lifecycle or apiSurface correction counts. Defaults to base.
   */
  inForce?: ReadonlyMap<string, ResolvedCatalogRecord>;
  /**
   * Backends a PROVIDER source listed successfully this run. A model whose own
   * backend is missing here has no authoritative voice in the run, which is what
   * demotes the aggregators to gap-fill for it (see planOne).
   */
  coveredBackends: ReadonlySet<string>;
  /**
   * Groups the discovery row in force claims, per model. An appended discovery
   * row SUPERSEDES that row - rowsInForce keeps one non-operator row per
   * (modelId, source) - so it has to re-claim what it replaces or the merge
   * drops every group this run did not happen to observe. Same invariant the
   * absence graduation honors in lifecyclePlan; both go through claimedGroups.
   */
  priorDiscoveryGroups?: ReadonlyMap<string, readonly FieldGroup[]>;
  /** Contributors on that same superseded row, so a re-claim keeps its provenance. */
  priorContributors?: ReadonlyMap<string, readonly ICatalogContributor[]>;
  /** planLifecycleSignals' providerUndated: the providers that report each model undated this run. */
  providerUndated?: ReadonlyMap<string, readonly string[]>;
  /**
   * Every registered provider source except those skipped as not configured, whether or not they
   * ran. A provider with no credentials releases what it held.
   */
  providerSourceNames: ReadonlySet<string>;
  operatorOwnedModelIds: ReadonlySet<string>;
  /**
   * Every id the static adapter tables ship. A dated one makes its alias refused an
   * introduction (datedSnapshotAliases), since the seed holds the snapshot and not the
   * alias. An alias the tables ship themselves (gpt-5.4-mini) is curated and exempt.
   */
  staticModelIds?: ReadonlySet<string>;
  /** Models a seed row, operator row or adapter literal presents; discovery leaves those alone. */
  presentationOwnedElsewhere?: ReadonlySet<string>;
  credentials: DiscoveryCredentials;
  policy: DiscoveryAutoEnablePolicy;
  knownPricedModelIds?: ReadonlySet<string>;
  /**
   * pricePlan's consensusPricedModelIds over the same contributions. When given it
   * REPLACES the source-quote half of hasTrustedPrice, so a model promotes only on
   * a price row that is in force or that this run's price plan will write.
   */
  consensusPricedModelIds?: ReadonlySet<string>;
  /**
   * Models the build's static adapter tables price in any unit (adapterBuildPricedModelIds). For a non-text model this
   * is the only trusted price; a text model's literal already arrives in knownPricedModelIds.
   */
  buildPricedModelIds?: ReadonlySet<string>;
  runStartedAt: Date;
  runId?: string;
}

export interface CatalogWritePlan {
  /** One entry per model this run would change; the report is identical in both modes. */
  diff: CatalogDiffEntry[];
  /** Rows to append, index-aligned with `diff`. */
  rows: IModelCatalogRowInput[];
  dropped: DroppedSourceRecord[];
  /** Every model id a PROVIDER reported, for absence bookkeeping. */
  sightedModelIds: Set<string>;
}

interface Candidate {
  modelId: string;
  fields: Map<string, unknown>;
  /** Which source supplied each field, for contributors[]. */
  sourceOfField: Map<string, string>;
  sourceNames: string[];
  sawProvider: boolean;
  pricesByKind: Array<{ kind: DiscoverySourceKind; price: DiscoveredPrice }>;
}

/**
 * Turn this run's source records into the catalog rows it would append.
 *
 * Diff-based by construction: a row is produced only when the merged view of that
 * model would actually change, so a second run over identical source data appends
 * nothing. The plan is computed the same way in report and write mode - report
 * mode is the caller declining to persist it, never a different calculation.
 */
export function planCatalogWrites(input: CatalogWriteInput): CatalogWritePlan {
  const dropped: DroppedSourceRecord[] = [];
  const candidates = collectCandidates(input.contributions, dropped);

  const diff: CatalogDiffEntry[] = [];
  const rows: IModelCatalogRowInput[] = [];
  const sightedModelIds = new Set<string>();
  const aliasesOfHeldSnapshots = datedSnapshotAliases([
    ...input.base.keys(),
    ...input.operatorOwnedModelIds,
    ...(input.staticModelIds ?? []),
  ]);

  for (const candidate of candidates.values()) {
    // Only a provider listing is a sighting. litellm and models.dev keep retired
    // ids in their tables forever, so counting an aggregator record would reset
    // the absence streak of every provider-dropped model and the K-miss protocol
    // (sec 5.10) could never fire.
    if (candidate.sawProvider) sightedModelIds.add(candidate.modelId);
    const existing = input.base.get(candidate.modelId);

    // An aggregator alone can neither add nor retire a model: without a provider
    // sighting there is no evidence the model exists at a backend we can call.
    if (!existing && !candidate.sawProvider) {
      dropped.push({
        source: candidate.sourceNames.join('+'),
        modelId: candidate.modelId,
        reason: 'aggregator-only model with no catalog row',
      });
      continue;
    }

    // Sighted above, and deliberately not introduced here (see isIntroducibleModelId).
    if (!existing && !isIntroducibleModelId(candidate.modelId)) {
      dropped.push({
        source: candidate.sourceNames.join('+'),
        modelId: candidate.modelId,
        reason: 'id is a dated snapshot or a fine-tune, not a model to introduce',
      });
      continue;
    }

    if (!existing && aliasesOfHeldSnapshots.has(candidate.modelId) && !input.staticModelIds?.has(candidate.modelId)) {
      dropped.push({
        source: candidate.sourceNames.join('+'),
        modelId: candidate.modelId,
        reason: 'id is the alias of a dated snapshot the catalog already holds',
      });
      continue;
    }

    const planned = planOne(candidate, existing, input, dropped);
    if ('reason' in planned) {
      dropped.push({ source: candidate.sourceNames.join('+'), modelId: candidate.modelId, reason: planned.reason });
      continue;
    }
    if ('unchanged' in planned) continue;

    diff.push(planned.entry);
    rows.push(planned.row);
  }

  return { diff, rows, dropped, sightedModelIds };
}

/** The `sightedModelIds` planCatalogWrites returns, for a caller that needs them before it plans. */
export function providerSightings(contributions: readonly SourceContribution[]): Set<string> {
  const sighted = new Set<string>();
  for (const candidate of collectCandidates(contributions, []).values()) {
    if (candidate.sawProvider) sighted.add(candidate.modelId);
  }
  return sighted;
}

function collectCandidates(
  contributions: readonly SourceContribution[],
  dropped: DroppedSourceRecord[]
): Map<string, Candidate> {
  const candidates = new Map<string, Candidate>();
  const ordered = [...contributions].sort((a, b) => (a.kind === 'provider' ? 0 : 1) - (b.kind === 'provider' ? 0 : 1));

  for (const contribution of ordered) {
    for (const record of contribution.records) {
      const modelId = typeof record?.modelId === 'string' ? record.modelId.trim() : '';
      if (!modelId) {
        dropped.push({ source: contribution.name, modelId: '<unknown>', reason: 'record has no modelId' });
        continue;
      }
      const patch = record.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        dropped.push({ source: contribution.name, modelId, reason: 'record patch is not an object' });
        continue;
      }

      const usable = usableFields(patch, contribution.name, modelId, dropped);
      if (usable.length === 0 && !record.pricing) {
        dropped.push({ source: contribution.name, modelId, reason: 'record carries no usable fields' });
        continue;
      }

      const candidate = candidates.get(modelId) ?? {
        modelId,
        fields: new Map<string, unknown>(),
        sourceOfField: new Map<string, string>(),
        sourceNames: [],
        sawProvider: false,
        pricesByKind: [],
      };
      // Contributions arrive in precedence order, so the first writer of a field
      // is the most authoritative one and later sources only fill gaps.
      for (const [key, value] of usable) {
        if (candidate.fields.has(key)) continue;
        candidate.fields.set(key, value);
        candidate.sourceOfField.set(key, contribution.name);
      }
      if (!candidate.sourceNames.includes(contribution.name)) candidate.sourceNames.push(contribution.name);
      if (contribution.kind === 'provider') candidate.sawProvider = true;
      if (record.pricing) candidate.pricesByKind.push({ kind: contribution.kind, price: record.pricing });
      candidates.set(modelId, candidate);
    }
  }

  return candidates;
}

/** Zod carries the rejected field in `path`, not in `message`, so a bare message names nothing. */
export function describeSchemaIssues(error: {
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>;
}): string {
  return error.issues.map(i => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

/** Fields this build knows and a feed is allowed to claim; everything else is dropped. */
function usableFields(
  patch: Record<string, unknown>,
  sourceName: string,
  modelId: string,
  dropped: DroppedSourceRecord[]
): Array<[string, unknown]> {
  const usable: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const group = FIELD_GROUP_OF[key as keyof ModelRecord];
    if (!group) {
      dropped.push({ source: sourceName, modelId, reason: `unknown field "${key}"` });
      continue;
    }
    if (FEED_FORBIDDEN_GROUPS.includes(group) && !FEED_CLAIMABLE_FIELDS.has(key)) {
      dropped.push({ source: sourceName, modelId, reason: `field "${key}" is seed- or operator-owned` });
      continue;
    }
    usable.push([key, value]);
  }
  return usable;
}

/**
 * A text model whose output reserve eats its whole context window leaves safeInputWindow
 * (ChatCompletionProcess) a non-positive input budget, and the chat path then refuses to build a
 * prompt at all. The static tables are held to that by modelCatalogInputBudget.test.ts, but
 * maxOutputTokens is in the feed-claimable `limits` group and a discovery row outranks the seed, so
 * a fetched claim could put the failure back with those tables still clean.
 *
 * Three remedies, in order of how much the row still tells us:
 *
 * `refuse` rejects the feed's number and hands the cap to whatever the catalog already holds. When
 * a non-starving maxOutputTokens is in force it is carried forward onto the draft (`carryForward`),
 * because mergeRows resolves per GROUP not per key: alongside a contextWindow claim the appended row
 * wins the whole `limits` group, so a deleted field would drop the read path to
 * DEFAULT_MAX_OUTPUT_TOKENS (4096) - a capability cut on exactly the frontier models with the
 * largest legitimate output. Preserving the value in force is the same rule mergeLifecycle applies:
 * absence of a fresh claim means "did not say", never "reset to the global default". Only with no
 * usable value in force does the field drop and the read-path fallback stand (which is already what
 * toModelInfo means by "unknown").
 *
 * `clamp` covers a window too small to fund even that fallback. Such a model still answers at a
 * lower output setting, so it keeps its row with a reserve that leaves the budget positive - half of
 * what is left after the buffer, the same split the static tables use.
 *
 * `drop` is only for a window at or under the buffer itself, where no reserve leaves room for a
 * prompt and the model could not answer at any setting.
 */
type StarvedOutputClaim =
  | { reason: string; action: 'refuse'; carryForward?: number }
  | { reason: string; action: 'drop' }
  | { reason: string; action: 'clamp'; to: number };

function starvedByOutputClaim(
  draft: Record<string, unknown>,
  contributed: Map<string, unknown>,
  inForceMaxOutputTokens: unknown
): StarvedOutputClaim | null {
  // Gate on the RESULTING draft, not on which field arrived. A run claiming only contextWindow
  // still lands the starving shape, because draft carries maxOutputTokens forward from the record
  // in force and both fields are in the `limits` group, so the appended row wins the pair.
  if (draft.type !== 'text') return null;
  if (!contributed.has('maxOutputTokens') && !contributed.has('contextWindow')) return null;
  const contextWindow = draft.contextWindow;
  const maxOutputTokens = draft.maxOutputTokens;
  if (typeof contextWindow !== 'number' || typeof maxOutputTokens !== 'number') return null;

  const starves = (output: number) => contextWindow - output - CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS <= 0;
  if (!starves(maxOutputTokens)) return null;

  const claim =
    `maxOutputTokens ${maxOutputTokens} leaves no input budget in a contextWindow of ${contextWindow} ` +
    `(safety buffer ${CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS})`;

  if (!starves(Math.min(contextWindow, DEFAULT_MAX_OUTPUT_TOKENS))) {
    // Carry a non-starving cap already in force forward rather than let the read path fall to the
    // global default. Excludes the value the draft already carries when it is the starving one.
    if (typeof inForceMaxOutputTokens === 'number' && !starves(inForceMaxOutputTokens)) {
      return {
        reason: `${claim}; carried forward the in-force maxOutputTokens ${inForceMaxOutputTokens}`,
        action: 'refuse',
        carryForward: inForceMaxOutputTokens,
      };
    }
    return { reason: `${claim}; maxOutputTokens dropped`, action: 'refuse' };
  }

  const halved = Math.floor((contextWindow - CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS) / 2);
  if (halved < 1) return { reason: `${claim}; no reserve leaves room for a prompt`, action: 'drop' };
  return { reason: `${claim}; clamped to ${halved}`, action: 'clamp', to: halved };
}

type PlanOneResult = { entry: CatalogDiffEntry; row: IModelCatalogRowInput } | { unchanged: true } | { reason: string };

/**
 * What a source said this run about disabling the model: only the fields it CONTRIBUTED, never the
 * row in force, whose autoDisabled may be a previous run's "awaiting price" that promotion exists to
 * clear.
 */
function sourceDisabledReasonOf(contributed: ReadonlyMap<string, unknown>): string | undefined {
  if (contributed.get('autoDisabled') !== true) return undefined;
  const reason = contributed.get('autoDisabledReason');
  return typeof reason === 'string' && reason.length > 0 ? reason : 'disabled by its source';
}

/**
 * The disable reason in force, when it is a provider's answer this run could not re-ask. A Bedrock
 * availability call that fails arrives as null by contract, so such a run contributes nothing about
 * availability; replacing the reason with promotion's verdict would erase a fact discovery only
 * reported, and the read path would then reclaim the group as a placeholder of its own.
 */
function providerDisableInForce(
  contributed: ReadonlyMap<string, unknown>,
  base: Record<string, unknown>,
  prior: readonly ICatalogContributor[] | undefined
): string | undefined {
  if (contributed.has('autoDisabled') || contributed.has('autoDisabledReason')) return undefined;
  if (base.autoDisabled !== true) return undefined;
  const reason = base.autoDisabledReason;
  const supplier = prior?.find(entry => entry.group === 'availability')?.source;
  // A legacy writer could restamp a provider disable with discovery's wording while keeping its
  // supplier. The credit takes precedence; only uncredited rows rely on the wording.
  if (supplier === DISCOVERY_CONTRIBUTOR) return undefined;
  if (supplier) return typeof reason === 'string' && reason.length > 0 ? reason : 'disabled by its source';
  return typeof reason === 'string' && reason.length > 0 && !isDiscoveryVerdict(reason) ? reason : undefined;
}

/**
 * Does this run's `autoDisabled: false` lift a disable the same source put on the row? Only a disable
 * credited to that source counts: the row in force holds it (discovery outranks seed for
 * `availability`), and the superseded discovery row names the source as the group's contributor. A
 * promotion, seed or operator disable is not the source's to take back. Operator rows never reach
 * `base` and outrank discovery on the read path, so a manual disable stands either way.
 */
function clearsOwnSourceDisable(
  candidate: Candidate,
  contributed: ReadonlyMap<string, unknown>,
  base: Record<string, unknown>,
  prior: readonly ICatalogContributor[] | undefined
): boolean {
  if (contributed.get('autoDisabled') !== false || base.autoDisabled !== true) return false;
  const source = candidate.sourceOfField.get('autoDisabled');
  return (
    source !== undefined && prior?.some(entry => entry.group === 'availability' && entry.source === source) === true
  );
}

function planOne(
  candidate: Candidate,
  existing: ResolvedCatalogRecord | undefined,
  input: CatalogWriteInput,
  dropped: DroppedSourceRecord[]
): PlanOneResult {
  const base = existing?.record ?? {};
  const contributed = new Map(
    contributedFields(candidate, base, existing !== undefined, input.coveredBackends, dropped)
  );
  const presentationElsewhere = input.presentationOwnedElsewhere?.has(candidate.modelId) === true;
  if (presentationElsewhere) {
    for (const key of FEED_CLAIMABLE_FIELDS) contributed.delete(key);
  }
  // A source's false is a clearance, not a claim: written anywhere else it would take over the
  // `availability` group of every row the source can vouch for.
  const clearsSourceDisable = clearsOwnSourceDisable(
    candidate,
    contributed,
    base,
    input.priorContributors?.get(candidate.modelId)
  );
  if (contributed.get('autoDisabled') === false && !clearsSourceDisable) contributed.delete('autoDisabled');
  const draft: Record<string, unknown> = { ...base };
  for (const [key, value] of contributed) draft[key] = value;
  if (clearsSourceDisable && !contributed.has('autoDisabledReason')) delete draft.autoDisabledReason;

  const lifecyclePatch = contributed.get('lifecycle');
  let claimsLifecycle = contributed.has('lifecycle');
  // Held under an absence deprecation, only a source's own sunset takes the lifecycle credit, even one
  // that moves no value; any other claim leaves it with absence, so absenceRecovery.ts can still undo it.
  const absenceHeld =
    input.priorContributors?.get(candidate.modelId)?.find(entry => entry.group === 'lifecycle')?.source ===
    ABSENCE_SOURCE;
  const claimsOwnSunset = reportsSunset(lifecyclePatch, input.runStartedAt.toISOString().slice(0, 10));
  let keepsAbsenceCredit = false;
  if (claimsLifecycle && isPlainObject(lifecyclePatch)) {
    const merged = mergeLifecycle(base, lifecyclePatch, candidate, dropped);
    if (merged) {
      draft.lifecycle = merged;
      keepsAbsenceCredit = absenceHeld && !claimsOwnSunset;
    } else {
      delete draft.lifecycle;
      claimsLifecycle = false;
    }
  }
  const heldProvider = heldLifecycleProvider(input, candidate.modelId);
  // A provider that is down this run cannot report the model dated or undated, so its earlier undated word stands.
  const downProvider =
    heldProvider &&
    heldLifecycle(base).deprecationDate === undefined &&
    !input.contributions.some(c => c.name === heldProvider)
      ? heldProvider
      : undefined;
  // The provider credited with the held lifecycle speaks for it when it is among the undated reporters.
  const undated = input.providerUndated?.get(candidate.modelId) ?? [];
  const undatedBy = (heldProvider && undated.includes(heldProvider) ? heldProvider : undated[0]) ?? downProvider;
  if (
    undatedBy &&
    dropsFutureDeprecation(draft, base, contributed, candidate, input, undatedBy, dropped, heldProvider)
  ) {
    claimsLifecycle = true;
  }

  const derivedGroups = new Set<FieldGroup>();
  const outputClaim = starvedByOutputClaim(draft, contributed, base.maxOutputTokens);
  let claimsMaxOutput = contributed.has('maxOutputTokens');
  if (outputClaim) {
    if (outputClaim.action === 'drop') return { reason: outputClaim.reason };
    dropped.push({
      source:
        candidate.sourceOfField.get('maxOutputTokens') ??
        candidate.sourceOfField.get('contextWindow') ??
        candidate.sourceNames.join('+'),
      modelId: candidate.modelId,
      reason: outputClaim.reason,
    });
    if (outputClaim.action === 'clamp') {
      draft.maxOutputTokens = outputClaim.to;
      derivedGroups.add('limits');
    } else if (outputClaim.carryForward !== undefined) {
      // The row wins the `limits` group, so it has to re-assert the in-force cap or the read path
      // would fall to DEFAULT_MAX_OUTPUT_TOKENS. Credit it to discovery, not the feed that starved.
      draft.maxOutputTokens = outputClaim.carryForward;
      claimsMaxOutput = true;
      derivedGroups.add('limits');
    } else {
      delete draft.maxOutputTokens;
      claimsMaxOutput = false;
    }
  }

  // The completions an INTRODUCTION needs to satisfy the append schema. After the
  // starved-output check on purpose: a defaulted zero window standing next to a
  // real output cap reads as a starving claim, which would drop the record.
  const introducing = !existing && candidate.sawProvider;
  const pinnedGroups = new Set<FieldGroup>();

  if (introducing && !(typeof draft.name === 'string' && draft.name.length > 0)) {
    // OpenAI lists every dated snapshot, legacy pin and non-product id it has
    // ever served and publishes a docs page only for what it sells, so a parsed
    // name is what decides which of those ids may become a model here (see
    // readNewModelFacts in sources/openai.ts). The other backends list product
    // ids, where the listed id IS the label.
    if (draft.backend === ModelBackend.OpenAI) {
      return { reason: 'OpenAI introduction refused: no docs page supplied a name for this id' };
    }
    draft.name = candidate.modelId;
    pinnedGroups.add('identity');
  }

  if (typeof draft.contextWindow !== 'number') {
    if (claimsMaxOutput) {
      // Both fields are the whole `limits` group and a row wins a group as a
      // unit, so keeping the cap claim would carry the zero below onto the read
      // path with it (see starvedByOutputClaim).
      delete draft.maxOutputTokens;
      claimsMaxOutput = false;
      dropped.push({
        source: candidate.sourceOfField.get('maxOutputTokens') ?? candidate.sourceNames.join('+'),
        modelId: candidate.modelId,
        reason: 'maxOutputTokens dropped: no context window to claim the limits group alongside it',
      });
    }
    // Satisfies the append schema WITHOUT claiming `limits`, so mergeRows never
    // copies it and the real window stays the aggregator join's to claim.
    draft.contextWindow = 0;
  }

  const probedAnswer = input.probedProfiles?.get(candidate.modelId);
  // A probe whose tool-free chat check could not confirm maxTokensParam verified
  // the transport only; the parameter is still predictMaxTokensParam's guess. The
  // terminal no-tools turn of a responses model sends that parameter on the chat
  // path (openaiBackend), so the guess is never written: the verified family
  // stands, the profile waits, and the model stays a probe candidate for the
  // next run (awaitsDispatch in runModelDiscovery.ts).
  const profileVerified = probedAnswer?.maxTokensParamVerified === true;
  const probed: DispatchAnswer | undefined = !probedAnswer
    ? undefined
    : profileVerified
      ? probedAnswer
      : { adapterFamily: probedAnswer.adapterFamily };
  if (withholdsOpenAiTools(draft, base, introducing, profileVerified)) {
    if (contributed.get('supportsTools') === true) {
      dropped.push({
        source: candidate.sourceOfField.get('supportsTools') ?? candidate.sourceNames.join('+'),
        modelId: candidate.modelId,
        reason: 'supportsTools claim refused: tools stay withheld until the toolTransport is verified',
      });
    }
    draft.supportsTools = false;
    pinnedGroups.add('modalities');
  }

  // No backend means nothing can dispatch the row, so it cannot be introduced.
  // Saying that plainly beats the append schema's enum rejection below.
  if (introducing && !(typeof draft.backend === 'string' && draft.backend.length > 0)) {
    return { reason: 'introduction refused: no usable backend on the record, so nothing can dispatch it' };
  }

  const ownedGroups = new Set<FieldGroup>(pinnedGroups);
  for (const key of contributed.keys()) {
    // A refused lifecycle block is not a claim: an ownedGroups entry no field
    // backs is overclaiming, which the row schema rejects at append time.
    if (key === 'lifecycle' && !claimsLifecycle) continue;
    if (key === 'maxOutputTokens' && !claimsMaxOutput) continue;
    const group = FIELD_GROUP_OF[key as keyof ModelRecord];
    if (group) ownedGroups.add(group);
  }

  const parsed = ModelRecordWrite.safeParse(draft);
  if (!parsed.success) {
    return { reason: `record failed the append schema: ${describeSchemaIssues(parsed.error)}` };
  }

  // Discovery only decides for records it introduced and has not promoted yet.
  // Every other transition is lifecycle automation (Phase 4), and re-deciding an
  // already-active model here would let a missing deployment credential
  // auto-disable a model the seed ships as invocable.
  const decides = !existing || statusOf(base) === 'discovered';
  let record = parsed.data;
  let decision: PromotionDecision | null = null;

  if (decides && (!record.adapterFamily || !record.dispatchProfile)) {
    const derived = probed ?? input.resolveDispatch?.(record);
    // A probed answer OVERWRITES the family: the resolver names 'openai-chat'
    // for every OpenAI id on the introducing run, so a verified responses model
    // would otherwise keep a family that contradicts its own transport. A
    // derived family is a guess and may only fill a gap.
    if (derived?.adapterFamily && (probed || !record.adapterFamily)) {
      record = { ...record, adapterFamily: derived.adapterFamily };
      ownedGroups.add('dispatch');
    }
    if (derived?.dispatchProfile && !record.dispatchProfile) {
      record = { ...record, dispatchProfile: derived.dispatchProfile };
      ownedGroups.add('dispatch');
    }
    if (profileVerified) {
      // Has to land in the same row as the profile: the pin below reads
      // base.supportsTools on every later run, and the probe runs only once.
      record = { ...record, supportsTools: true };
      ownedGroups.add('modalities');
      // Not DISPATCH_SEED_CONTRIBUTOR: this profile was verified against the
      // provider, and the row is where an operator reads which of the two it is.
      derivedGroups.add('dispatch');
    }
  }

  // A model a source declares sunset THIS run is not a promotion candidate:
  // deciding it again would overwrite the declared status with 'active' or
  // 'discovered' while keeping its dates, and the transition would only land on
  // a later run, once the status in force stopped reading 'discovered'. Only
  // typed lifecycle reaches this overlay - planLifecycleSignals strips the
  // uncorroborated docs kind first - so the status is a source's claim rather
  // than a parse artifact.
  if (decides && !LIFECYCLE_SUNSET_STATUSES.has(record.lifecycle?.status ?? '')) {
    const sourceDisabledReason =
      sourceDisabledReasonOf(contributed) ??
      providerDisableInForce(contributed, base, input.priorContributors?.get(candidate.modelId));
    decision = evaluatePromotion({
      record,
      policy: input.policy,
      credentials: input.credentials,
      hasTrustedPrice: hasTrustedPrice(candidate, record.type, input),
      awaitingPrice:
        record.type !== 'text'
          ? 'no-build-literal'
          : candidate.pricesByKind.some(entry => entry.kind === 'aggregator')
            ? 'aggregator-quote'
            : 'none',
      sourceDisabledReason,
    });
    // autoDisabledReason is omitted rather than set to undefined so a promotion
    // reads as a removed key in the diff instead of a key that is still there.
    const withoutReason = omit(record, 'autoDisabledReason');
    // The uncorroborated wording is read off this run's aggregator fetches, and a
    // run where every aggregator was skipped for the interval guard or failed would
    // otherwise flip it back to plain "awaiting price" and append a catalog row for
    // the wording alone. The wording in force stands unless an aggregator that lists
    // this model contributed: one that lists it and quoted nothing is a real change.
    const reasonInForce = base.autoDisabledReason;
    const keepReasonInForce =
      !decision.promote &&
      decision.autoDisabledReason === AWAITING_PRICE_REASON &&
      reasonInForce === UNCORROBORATED_PRICE_REASON &&
      !input.contributions.some(
        contribution => contribution.kind === 'aggregator' && candidate.sourceNames.includes(contribution.name)
      );
    record = decision.promote
      ? { ...withoutReason, lifecycle: { ...record.lifecycle, status: 'active' }, autoDisabled: false }
      : {
          ...withoutReason,
          lifecycle: { ...record.lifecycle, status: 'discovered' },
          autoDisabled: true,
          autoDisabledReason: keepReasonInForce ? reasonInForce : decision.autoDisabledReason,
        };
    ownedGroups.add('lifecycle');
    ownedGroups.add('availability');
    // The read path reads the `availability` credit as who disabled the model, so a verdict is
    // credited to discovery only when this run decided the disable: the row was not disabled
    // before, or this run cleared the source's own disable first (whose clearance would otherwise
    // take the credit). A row already disabled that got no availability answer keeps its carried
    // credit, whatever its wording: a pre-change writer restamped provider disables to verdicts.
    const decidedThisRun = base.autoDisabled !== true || clearsSourceDisable;
    if (record.autoDisabled === true && decidedThisRun && isDiscoveryVerdict(record.autoDisabledReason)) {
      derivedGroups.add('availability');
    }
  }

  const priorContributors = input.priorContributors?.get(candidate.modelId);
  const credited = new Map<FieldGroup, string>();
  if (keepsAbsenceCredit) credited.set('lifecycle', ABSENCE_SOURCE);
  const sourceStatesApiSurface = API_SURFACE_KEYS.some(key => contributed.has(key));
  // Group provenance cannot distinguish carried sibling flags from fresh source claims, so release the
  // carried flags when a source starts speaking for the model. Build-described models release them too.
  const releasedKeys =
    inheritedFromSibling(priorContributors) && (describedByBuild(record.id, input) || sourceStatesApiSurface)
      ? API_SURFACE_KEYS.filter(key => record[key] !== undefined && !contributed.has(key))
      : [];
  if (releasedKeys.length > 0) {
    record = omit(record, releasedKeys) as ModelRecord;
  } else {
    // Any run, not only the promotion window: a model promoted before this group existed gets its copy once.
    const inherited = inheritedApiSurface(record, input);
    if (inherited) {
      record = { ...record, ...inherited.values };
      ownedGroups.add('apiSurface');
      credited.set('apiSurface', `${SIBLING_CONTRIBUTOR_PREFIX}${inherited.siblingId}`);
    }
  }

  if (ownedGroups.size === 0 && releasedKeys.length === 0) return { unchanged: true };

  const owned = claimedGroups(record, ownedGroups, input.priorDiscoveryGroups?.get(candidate.modelId)).filter(
    group => !(presentationElsewhere && group === 'presentation')
  );
  if (owned.length === 0) return { unchanged: true };
  const contributors = contributorsFor(candidate, contributed, owned, priorContributors, derivedGroups, credited);
  const changedKeys = [...new Set([...changedWithinGroups(base, record, owned), ...releasedKeys])].sort();
  // Provenance affects curation of disables and release of sibling copies, even if values stay equal.
  const availabilitySource = (credits: readonly ICatalogContributor[] | undefined) =>
    credits?.find(entry => entry.group === 'availability')?.source;
  const sourceReplacedSibling = inheritedFromSibling(priorContributors) && sourceStatesApiSurface;
  if (
    existing &&
    (sourceReplacedSibling ||
      (record.autoDisabled === true && availabilitySource(contributors) !== availabilitySource(priorContributors)))
  ) {
    changedKeys.push('contributors');
    changedKeys.sort();
  }
  // Written once: the next run holds the source's credit, not absence's.
  const lifecycleCredit = contributors.find(entry => entry.group === 'lifecycle')?.source;
  const recreditsAbsence =
    absenceHeld && claimsOwnSunset && lifecycleCredit !== undefined && lifecycleCredit !== ABSENCE_SOURCE;
  if (existing && recreditsAbsence && !changedKeys.includes('contributors')) {
    changedKeys.push('contributors');
    changedKeys.sort();
  }
  if (existing && changedKeys.length === 0) return { unchanged: true };

  const lifecycleStatus = record.lifecycle?.status ?? 'discovered';
  const entry: CatalogDiffEntry = {
    modelId: candidate.modelId,
    kind: existing ? 'updated' : 'added',
    ownedGroups: owned,
    changedKeys,
    lifecycleStatus,
    promoted: decision?.promote === true,
    blockedBy: decision?.blockedBy ?? [],
    operatorOwned: input.operatorOwnedModelIds.has(candidate.modelId),
  };

  const row: IModelCatalogRowInput = {
    modelId: candidate.modelId,
    source: 'discovery',
    patch: record,
    ownedGroups: owned,
    effectiveFrom: input.runStartedAt,
    contributors,
    note: `discovery:${candidate.sourceNames.join('+')}@${input.runStartedAt.toISOString()}`,
    runId: input.runId,
  };

  return { entry, row };
}

/**
 * The lifecycle block an appended row would carry: what a source reported laid
 * over what the catalog holds, never the source's object wholesale. Absence of a
 * date means "did not say", never "remove" - a status-only feed (models.dev)
 * replacing the block would erase a deprecation date already in force, and once
 * past, that date is what hides the model, so erasing it un-hides a sunset model
 * in every picker.
 *
 * Status and dates only move toward sunset, as in foldLifecycle (llm-adapters mergeCatalog.ts):
 * a claim that would step back is clamped and reported, or it would re-append every run.
 *
 * Undefined means the block is refused: dates with no status anywhere have
 * nothing to hide the model at.
 */
function mergeLifecycle(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  candidate: Candidate,
  dropped: DroppedSourceRecord[]
): Record<string, unknown> | undefined {
  const held = isPlainObject(base.lifecycle) ? base.lifecycle : {};
  const merged: Record<string, unknown> = { ...held, ...patch };
  const heldStatus = statusOf(base) ?? '';
  const claimed = typeof patch.status === 'string' ? patch.status : undefined;
  const source = candidate.sourceOfField.get('lifecycle') ?? DISCOVERY_CONTRIBUTOR;

  // Stepping back down the status order is operator work; dates still merge and the refusal is reported.
  const heldRank = lifecycleStatusRank(heldStatus);
  const claimedRank = lifecycleStatusRank(claimed);
  if (claimed && heldRank !== undefined && (claimedRank === undefined || claimedRank < heldRank)) {
    merged.status = heldStatus;
    const verb =
      LIFECYCLE_SUNSET_STATUSES.has(heldStatus) && !LIFECYCLE_SUNSET_STATUSES.has(claimed) ? 'resurrect' : 'step back';
    dropped.push({
      source,
      modelId: candidate.modelId,
      reason: `lifecycle status "${claimed}" would ${verb} a model the catalog holds as "${heldStatus}"; kept "${heldStatus}"`,
    });
  }

  // The read path folds to the earliest date across sources, so a later date appended here would
  // never take effect and would re-append on every run. Dates only move earlier.
  for (const key of LIFECYCLE_DATE_KEYS) {
    const inForce = held[key];
    const claimedDate = patch[key];
    if (typeof inForce === 'string' && typeof claimedDate === 'string' && claimedDate > inForce) {
      merged[key] = inForce;
      dropped.push({
        source,
        modelId: candidate.modelId,
        reason: `lifecycle ${key} "${claimedDate}" is later than the "${inForce}" in force; kept "${inForce}"`,
      });
    }
  }

  if (typeof merged.status !== 'string') {
    dropped.push({
      source,
      modelId: candidate.modelId,
      reason: 'lifecycle dates with no status behind them, in the patch or in force',
    });
    return undefined;
  }
  return merged;
}

function heldLifecycle(base: Record<string, unknown>): Record<string, unknown> {
  return isPlainObject(base.lifecycle) ? base.lifecycle : {};
}

/** The provider the owned discovery row credits with the model's lifecycle, if any. */
function heldLifecycleProvider(input: CatalogWriteInput, modelId: string): string | undefined {
  if (!input.priorDiscoveryGroups?.get(modelId)?.includes('lifecycle')) return undefined;
  const source = input.priorContributors?.get(modelId)?.find(c => c.group === 'lifecycle')?.source;
  if (!source) return undefined;
  return input.providerSourceNames.has(source) ? source : undefined;
}

/**
 * A provider reporting the model in a non-sunset status with no deprecation date outranks a
 * FUTURE date an aggregator reports or an earlier discovery row holds, which mergeLifecycle
 * would otherwise carry forward forever. Removes the date from `draft` and credits the lifecycle
 * group to the provider; returns whether it did. The provider may be one that is down this run but
 * credited on the held row as having reported the model undated.
 *
 * Left alone: a date already reached (the model is hidden, and un-hiding is operator work), a
 * date under a sunset status, a date a provider supplied this run, a held date whose
 * lifecycle credit on the discovery row is a different provider, and a held date the discovery
 * row does not own (a seed's; operator rows never reach `base`).
 */
function dropsFutureDeprecation(
  draft: Record<string, unknown>,
  base: Record<string, unknown>,
  contributed: Map<string, unknown>,
  candidate: Candidate,
  input: CatalogWriteInput,
  provider: string,
  dropped: DroppedSourceRecord[],
  heldProvider: string | undefined
): boolean {
  const lifecycle = draft.lifecycle;
  if (!isPlainObject(lifecycle)) return false;
  const { deprecationDate: date, status } = lifecycle;
  // isModelDeprecated hides a model from the day its date arrives, so a date of today has passed.
  const today = input.runStartedAt.toISOString().slice(0, 10);
  if (typeof date !== 'string' || date <= today) return false;
  if (typeof status !== 'string' || LIFECYCLE_SUNSET_STATUSES.has(status)) return false;

  const held = heldLifecycle(base);
  const heldDate = typeof held.deprecationDate === 'string' ? held.deprecationDate : undefined;
  if (heldDate !== undefined) {
    if (heldDate <= today) return false;
    if (!input.priorDiscoveryGroups?.get(candidate.modelId)?.includes('lifecycle')) return false;
    if (heldProvider && heldProvider !== provider) {
      dropped.push({
        source: provider,
        modelId: candidate.modelId,
        reason:
          `held deprecationDate ${heldDate} kept: supplied by ${heldProvider}, ` +
          `${provider} reports the model "${status}" undated`,
      });
      return false;
    }
  }

  const incoming = contributed.get('lifecycle');
  const incomingSource =
    isPlainObject(incoming) && incoming.deprecationDate === date ? candidate.sourceOfField.get('lifecycle') : undefined;
  if (incomingSource && input.contributions.some(c => c.name === incomingSource && c.kind === 'provider')) {
    return false;
  }

  draft.lifecycle = omit(lifecycle, 'deprecationDate');
  contributed.set('lifecycle', draft.lifecycle);
  candidate.sourceOfField.set('lifecycle', provider);
  const providerDown = !input.contributions.some(c => c.name === provider);
  const why = providerDown
    ? `${provider} reported the model "${status}" with no deprecation date on an earlier run and is not reporting this run`
    : `${provider} reports the model "${status}" with no deprecation date`;
  dropped.push({
    source: incomingSource ?? provider,
    modelId: candidate.modelId,
    reason:
      heldDate === date ? `held deprecationDate ${date} cleared: ${why}` : `deprecationDate ${date} refused: ${why}`,
  });
  return true;
}

/**
 * Whether an OpenAI record's tools stay off, whatever a feed says about them.
 *
 * OpenAI runs two incompatible tool conventions on one endpoint and nothing in
 * the id says which a model takes - resolveDispatchForRecord
 * (llm-adapters/src/dispatchResolver.ts) guesses 'chat' - and a wrong
 * toolTransport fails SILENTLY, with the model narrating "Calling the tool
 * now..." as prose. A feed's "it has tools" is not the claim needed, so tools
 * wait for the transport itself to be answered (dispatchProbe.ts). It holds past
 * the introducing run because promotion can flip the record to 'active' in the
 * same run an aggregator first joins it.
 *
 * This writes the DISCOVERY row only. An operator row that owns `modalities`
 * outranks it on the read path; one that pins only a rank or a name does not,
 * which is why an operator row is not consulted here.
 */
function withholdsOpenAiTools(
  draft: Record<string, unknown>,
  base: Record<string, unknown>,
  introducing: boolean,
  probed: boolean
): boolean {
  if (draft.backend !== ModelBackend.OpenAI) return false;
  // Before the base check, or the pin the probe just answered would re-engage
  // off the supportsTools: false it wrote on an earlier run.
  if (probed) return false;
  return introducing || base.supportsTools === false;
}

/**
 * The apiSurface flags a Claude model that states none copies from its newest active sibling no newer than
 * itself: same vendor, adapterFamily and product line, at or below its version, so a new release never
 * rewrites what an older model was copied from. A sibling's flags are what its rows state over what the
 * seed tables say for it, and inheritApiSurface (common claudeToolCapabilities.ts) keeps a copied forced
 * tool_choice or prefill from widening the model's own answer and never copies refusal fallback. Skipped
 * for an id with no Claude version and for a model the build already describes, where a copied discovery
 * value would outrank the build's own answer. An operator row still overrides each flag (PER_KEY_GROUPS in
 * llm-adapters mergeCatalog.ts).
 */
function inheritedApiSurface(
  record: ModelRecord,
  input: CatalogWriteInput
): { values: Partial<ApiSurface>; siblingId: string } | undefined {
  if (Object.keys(statedApiSurface(record)).length > 0 || describedByBuild(record.id, input)) return undefined;
  const version = parseClaudeModelId(record.id);
  const family = adapterFamilyOf(record, input);
  if (!version || !family) return undefined;

  let newest: { id: string; releaseDate?: string; values: Partial<ApiSurface> } | undefined;
  for (const [id, resolved] of input.inForce ?? input.base) {
    const sibling = resolved.record;
    if (id === record.id || sibling.vendor !== record.vendor || statusOf(sibling) !== 'active') continue;
    const siblingVersion = parseClaudeModelId(id);
    if (siblingVersion?.family !== version.family || compareVersions(siblingVersion, version) > 0) continue;
    if (adapterFamilyOf(sibling, input) !== family) continue;
    const seeded =
      typeof sibling.backend === 'string'
        ? seedApiSurface({ id, backend: sibling.backend as ModelRecord['backend'], adapterFamily: family })
        : undefined;
    const values = { ...seeded, ...statedApiSurface(sibling) };
    delete values.refusalFallback;
    if (Object.keys(values).length === 0) continue;
    const releaseDate = typeof sibling.releaseDate === 'string' ? sibling.releaseDate : undefined;
    const contender = { id, releaseDate, values };
    if (!newest || newerModel(contender, newest) < 0) newest = contender;
  }
  if (!newest) return undefined;
  const own = {
    id: record.id,
    backend: record.backend,
    adapterFamily: family,
    thinkingStyle: record.reasoning?.style === 'anthropic-adaptive' ? ('adaptive' as const) : undefined,
  };
  return { values: inheritApiSurface(own, newest.values), siblingId: newest.id };
}

/** The adapter tables ship the model, or the seed tables give it a full apiSurface verdict. */
function describedByBuild(modelId: string, input: CatalogWriteInput): boolean {
  return input.staticModelIds?.has(modelId) === true || seedDescribes({ id: modelId });
}

const inheritedFromSibling = (contributors: readonly ICatalogContributor[] | undefined): boolean =>
  contributors?.some(entry => entry.group === 'apiSurface' && entry.source.startsWith(SIBLING_CONTRIBUTOR_PREFIX)) ===
  true;

/** The record's adapterFamily, or the one the resolver would give it (seed rows carry none). */
function adapterFamilyOf(record: Record<string, unknown>, input: CatalogWriteInput): AdapterFamily | undefined {
  if (typeof record.adapterFamily === 'string') return record.adapterFamily as AdapterFamily;
  if (typeof record.id !== 'string' || typeof record.backend !== 'string') return undefined;
  return input.resolveDispatch?.(record as unknown as ModelRecord)?.adapterFamily;
}

type ClaudeVersion = Pick<ParsedClaudeModelId, 'major' | 'minor'>;

/** Negative when `a` is the older version; a bare major (`claude-opus-5`) is its `.0`. */
const compareVersions = (a: ClaudeVersion, b: ClaudeVersion): number =>
  a.major - b.major || (a.minor ?? 0) - (b.minor ?? 0);

/** Sort order, newest first: the Claude version, then releaseDate, then id. */
function newerModel(a: { id: string; releaseDate?: string }, b: { id: string; releaseDate?: string }): number {
  const versionA = parseClaudeModelId(a.id);
  const versionB = parseClaudeModelId(b.id);
  const byVersion = versionA && versionB ? compareVersions(versionB, versionA) : 0;
  if (byVersion !== 0) return byVersion;
  const released = (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '');
  return released !== 0 ? released : a.id.localeCompare(b.id);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** lifecycle.status off an unvalidated base record, or undefined when absent. */
function statusOf(base: Record<string, unknown>): string | undefined {
  const lifecycle = base.lifecycle;
  if (!lifecycle || typeof lifecycle !== 'object') return undefined;
  const status = (lifecycle as { status?: unknown }).status;
  return typeof status === 'string' ? status : undefined;
}

/** Keys inside the claimed groups whose value the appended row would change. */
function changedWithinGroups(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
  owned: readonly FieldGroup[]
): string[] {
  const inScope = (key: string): boolean => {
    const group = FIELD_GROUP_OF[key as keyof ModelRecord];
    return group !== undefined && owned.includes(group);
  };
  const keys = new Set([...Object.keys(base), ...Object.keys(next)].filter(inScope));
  return [...keys].filter(key => !isEqual(base[key], next[key])).sort();
}

function contributorsFor(
  candidate: Candidate,
  contributed: ReadonlyMap<string, unknown>,
  owned: readonly FieldGroup[],
  prior: readonly ICatalogContributor[] | undefined,
  // Groups this module computed a value for rather than took from a feed. Crediting the feed for a
  // number we invented would make the row claim the provider reported it.
  derived?: ReadonlySet<FieldGroup>,
  // Groups this run filled from a named origin (an inherited apiSurface names its sibling).
  credited?: ReadonlyMap<FieldGroup, string>
): ICatalogContributor[] {
  const bySource = new Map<FieldGroup, string>();
  for (const key of contributed.keys()) {
    const group = FIELD_GROUP_OF[key as keyof ModelRecord];
    const source = candidate.sourceOfField.get(key);
    // First writer of a group's first field is the source that group is credited to.
    if (group && source && !bySource.has(group)) bySource.set(group, source);
  }
  // A group re-claimed but not re-observed keeps the provenance of the row it
  // supersedes; crediting discovery would erase which feed the data came from.
  const carried = new Map((prior ?? []).map(entry => [entry.group, entry.source] as const));
  return owned.flatMap(group => {
    const origin = credited?.get(group);
    if (origin) return [{ group, source: origin }];
    if (derived?.has(group)) return [{ group, source: DISCOVERY_CONTRIBUTOR }];
    const source = bySource.get(group) ?? carried.get(group);
    if (source) return [{ group, source }];
    // An unknown `availability` supplier is left uncredited: the read path takes a discovery credit
    // as proof discovery invented the disable, and without one it falls back to the reason's wording.
    if (group === 'availability') return [];
    return [{ group, source: group === 'dispatch' ? DISPATCH_SEED_CONTRIBUTOR : DISCOVERY_CONTRIBUTOR }];
  });
}

/**
 * The fields a candidate is allowed to write, given who reported it this run.
 *
 * An aggregator alone may fill a gap but never overwrite. models.dev and litellm
 * are the only voices left on a run where the model's own provider did not list
 * (a 429, an outage, a credential rotation), and they carry a coarser view of
 * the same fields: their `reasoning` block has no style, and their context
 * windows lag. Letting them win rewrites provider-supplied values until the next
 * healthy run reverts it - two rows per model per flap, forever - and their own
 * contract is enrichment, not authority. A run where the backend WAS listed
 * leaves them free to update, because provider records outrank theirs in
 * collectCandidates and a surviving aggregator value is one no provider claimed.
 */
function contributedFields(
  candidate: Candidate,
  base: Record<string, unknown>,
  isExisting: boolean,
  coveredBackends: ReadonlySet<string>,
  dropped: DroppedSourceRecord[]
): Map<string, unknown> {
  const backend = typeof base.backend === 'string' ? base.backend : undefined;
  const enrichOnly = isExisting && !candidate.sawProvider && !(backend !== undefined && coveredBackends.has(backend));
  if (!enrichOnly) return candidate.fields;

  const contributed = new Map<string, unknown>();
  for (const [key, value] of candidate.fields) {
    if (base[key] !== undefined) {
      dropped.push({
        source: candidate.sourceOfField.get(key) ?? candidate.sourceNames.join('+'),
        modelId: candidate.modelId,
        reason: `aggregator may not overwrite "${key}" on a run no ${backend ?? 'provider'} listing succeeded`,
      });
      continue;
    }
    contributed.set(key, value);
  }
  return contributed;
}

/**
 * What an appended row claims: the groups this run decided, plus whatever the
 * discovery row it supersedes claimed, intersected with the groups its record
 * actually supplies so the append schema's "no overclaiming" rule always holds.
 */
export function claimedGroups(
  record: ModelRecord,
  claimed: ReadonlySet<FieldGroup>,
  prior: readonly FieldGroup[] | undefined
): FieldGroup[] {
  const supplied = new Set(groupsTouchedByPatch(record as unknown as Record<string, unknown>));
  const all = new Set<FieldGroup>(claimed);
  for (const group of prior ?? []) if (supplied.has(group)) all.add(group);
  return FIELD_GROUPS.filter(group => all.has(group));
}

/**
 * Trusted per sec 5.9: a provider's own API, two aggregators inside the
 * agreement band, or a price row in force or an adapter price literal (both
 * arriving as `knownPricedModelIds`). A lone
 * aggregator is a flag, not a price; promotion words that denial separately.
 * With `consensusPricedModelIds` the source-quote clauses defer to pricePlan's
 * consensus, which also refuses a provider quote no mirror corroborates.
 *
 * A non-text model is billed from code catalogs, never from price rows, so its only
 * trusted price is a literal in this build's static adapter tables. BFL and video ids
 * are never in them, so those stay unpromoted under the `priced` policy.
 */
export function hasTrustedPrice(
  candidate: Pick<Candidate, 'modelId' | 'pricesByKind'>,
  type: string,
  {
    knownPricedModelIds,
    consensusPricedModelIds,
    buildPricedModelIds,
  }: Pick<CatalogWriteInput, 'knownPricedModelIds' | 'consensusPricedModelIds' | 'buildPricedModelIds'>
): boolean {
  if (type !== 'text') return buildPricedModelIds?.has(candidate.modelId) === true;
  if (knownPricedModelIds?.has(candidate.modelId)) return true;
  if (consensusPricedModelIds) return consensusPricedModelIds.has(candidate.modelId);
  if (candidate.pricesByKind.some(entry => entry.kind === 'provider')) return true;

  const aggregated = candidate.pricesByKind.filter(entry => entry.kind === 'aggregator').map(entry => entry.price);
  if (aggregated.length < 2) return false;
  return aggregated.every(price => withinTolerance(price, aggregated[0]));
}

function withinTolerance(a: DiscoveredPrice, b: DiscoveredPrice): boolean {
  return (
    relativeGap(a.inputPerMTok, b.inputPerMTok) <= PRICE_AGREEMENT_TOLERANCE &&
    relativeGap(a.outputPerMTok, b.outputPerMTok) <= PRICE_AGREEMENT_TOLERANCE
  );
}

/**
 * Fractional distance between two rates against the LARGER magnitude, so a
 * $3 -> $6 move and a $6 -> $3 move both read as one move of the same size.
 * Scale-invariant, so it is the same number in $/MTok and in $/token.
 */
export function relativeGap(a: number, b: number): number {
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return scale === 0 ? 0 : Math.abs(a - b) / scale;
}

/** Metric inputs the run report and the drivers both read off one plan. */
export function summarizeDiff(diff: readonly CatalogDiffEntry[]): {
  added: string[];
  promoted: string[];
  blockedByDispatch: string[];
  operatorConflicts: string[];
} {
  return {
    added: diff.filter(entry => entry.kind === 'added').map(entry => entry.modelId),
    promoted: diff.filter(entry => entry.promoted).map(entry => entry.modelId),
    blockedByDispatch: diff.filter(entry => isDispatchBlocked(entry.blockedBy)).map(entry => entry.modelId),
    operatorConflicts: diff.filter(entry => entry.operatorOwned).map(entry => entry.modelId),
  };
}
