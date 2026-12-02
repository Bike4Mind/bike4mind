import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Link,
  Modal,
  ModalClose,
  ModalDialog,
  Option,
  Select,
  Stack,
  Textarea,
  ToggleButtonGroup,
  Typography,
} from '@mui/joy';
import type {
  IDataLakeResearchConfigResponse,
  IDataLakeResearchRunDocument,
  ModelInfo,
  ModelName,
  ResearchPreset,
  ResearchItemRuleAction,
  ResearchDropBucket,
  ResearchPresetId,
  ResearchRunLevers,
  ResearchRunTotals,
  ResearchSource,
  ResearchScheduleCadence,
  ResearchScheduleOutcome,
  ResearchScheduleSkipReason,
  ResearchUnlistedSources,
} from '@bike4mind/common';
import {
  feedLabel,
  cleanResearchItemRuleCondition,
  isResearchRunInFlight,
  RESEARCH_CONFIG_NAME_MAX_CHARS,
  RESEARCH_CONFIG_QUERY_MAX_CHARS,
  RESEARCH_DROP_REASONS,
  RESEARCH_FEED_URL_MAX_CHARS,
  RESEARCH_ITEM_RULE_ACTIONS,
  RESEARCH_ITEM_RULE_CONDITION_MAX_CHARS,
  RESEARCH_ITEM_RULES_MAX,
  researchItemRuleKey,
  RESEARCH_COST_CEILING_MICRO_USD_DEFAULT,
  RESEARCH_COST_CEILING_MICRO_USD_LIMIT,
  RESEARCH_MAX_AUTO_ADMITS_DEFAULT,
  RESEARCH_MAX_AUTO_ADMITS_LIMIT,
  RESEARCH_MAX_PROPOSALS_DEFAULT,
  RESEARCH_MAX_PROPOSALS_LIMIT,
  RESEARCH_MAX_RESULTS_DEFAULT,
  RESEARCH_MAX_RESULTS_LIMIT,
  RESEARCH_MIN_RELEVANCE_DEFAULT,
  RESEARCH_PRESET_IDS,
  RESEARCH_PRESETS,
  RESEARCH_RECENCY_DAYS_LIMIT,
  RESEARCH_RELEVANCE_MODEL_DEFAULT,
  RESEARCH_REVIEW_BACKLOG_LIMIT_DEFAULT,
  RESEARCH_REVIEW_BACKLOG_LIMIT_MAX,
  RESEARCH_SCHEDULE_CADENCES,
  normalizeDomainEntry,
  upgradeLegacyResearchLevers,
} from '@bike4mind/common';
import type { ResearchConfigInput } from '@client/app/hooks/data/dataLakes';
import ModelSelection from '@client/app/components/Session/ModelSelection';
import type { ResearchModelOption } from '@client/app/utils/researchJudgeModels';

import { SiteListsEditor } from './research/SiteListsEditor';
import { SITE_LIST_KEYS, SITE_LIST_LABELS } from './research/siteListLabels';

export interface DataLakeResearchPanelProps {
  configs: IDataLakeResearchConfigResponse[] | undefined;
  runs: IDataLakeResearchRunDocument[] | undefined;
  isLoading: boolean;
  error: unknown;
  /** The lake's live pending-proposal count - the same number the scheduler compares against each
   *  config's `reviewBacklogLimit`. Undefined while it has not loaded yet. */
  pendingProposals?: number;
  /** Relevance-judge models, already ordered and labelled by `researchJudgeModelOptions`. */
  modelOptions: ResearchModelOption[];
  /** True while the model catalog is still being fetched, so an empty `modelOptions` is not yet a verdict. */
  modelsLoading?: boolean;
  /** The "no model chosen" option's label, naming what the run falls back to. */
  defaultModelLabel?: string;
  isCreating?: boolean;
  /** The config a save, delete or start is in flight for, so only its own row shows busy. */
  savingConfigId?: string | null;
  deletingConfigId?: string | null;
  startingConfigId?: string | null;
  /** Settles when the save does: the form closes on resolve and keeps the draft on reject. */
  onCreate: (input: ResearchConfigInput) => Promise<unknown>;
  onUpdate: (configId: string, input: ResearchConfigInput) => Promise<unknown>;
  onDelete: (configId: string) => void;
  onStartRun: (configId: string) => void;
  /** Whether the open create/edit form holds edits not yet saved, so the host can confirm before closing. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Absent, the held line shows no link: the host has no Proposals tab to open. */
  onReviewProposals?: () => void;
  /** The scheduler skips a lake that is not live, so a draft lake's schedule says when it will start. */
  lakeIsDraft?: boolean;
}

interface ItemRuleDraft {
  condition: string;
  action: ResearchItemRuleAction;
}

const ITEM_RULE_ACTION_LABEL: Record<ResearchItemRuleAction, string> = {
  block: 'Block',
  review: 'Send to review',
};

/** Every field a string (item rules are rows of strings), because that is what a form holds; conversion happens once, at submit. */
interface ConfigDraft {
  name: string;
  source: ResearchSource;
  feedUrl: string;
  query: string;
  model: string;
  maxResults: string;
  maxProposals: string;
  recencyDays: string;
  /** The percent as typed. Stored values are 0-1; see `minRelevanceFromDraft`. */
  minRelevance: string;
  /** The stored value and how it displayed, so an unedited field saves the stored value untouched. */
  minRelevanceBase: { text: string; value: number };
  costCeilingUsd: string;
  trustedDomains: string[];
  autoAdmitTrusted: boolean;
  maxAutoAdmits: string;
  reviewDomains: string[];
  unlistedSources: ResearchUnlistedSources;
  blockedDomains: string[];
  itemRules: ItemRuleDraft[];
  proposedTags: string;
  cadence: ResearchScheduleCadence;
  reviewBacklogLimit: string;
}

const microUsdToUsdInput = (micro: number): string => (micro / 1_000_000).toFixed(2);

/** Fixed one-decimal percent for the form field, so the same stored value always renders the same text. */
const relevanceToPercentText = (value: number): string => (value * 100).toFixed(1);

/** The percent in running text: no trailing ".0". */
const relevanceToPercentLabel = (value: number): string => `${Number((value * 100).toFixed(1))}%`;

const relevanceBase = (value: number): ConfigDraft['minRelevanceBase'] => ({
  text: relevanceToPercentText(value),
  value,
});

/** Unedited text keeps the stored value, so an API-set 0.123456 never drifts on an unrelated save. */
const minRelevanceFromDraft = (draft: ConfigDraft): number => {
  const trimmed = draft.minRelevance.trim();
  if (trimmed === draft.minRelevanceBase.text) return draft.minRelevanceBase.value;
  const percent = parseNumber(trimmed, RESEARCH_MIN_RELEVANCE_DEFAULT * 100);
  return Math.round(percent * 10) / 1000;
};

const MIN_RELEVANCE_RANGE_ERROR = 'Enter a percent from 0 to 100.';
const MIN_RELEVANCE_SCALE_ERROR = 'Enter a percent, for example 60';

const minRelevanceError = (draft: ConfigDraft): string | undefined => {
  const trimmed = draft.minRelevance.trim();
  if (!trimmed || trimmed === draft.minRelevanceBase.text) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return MIN_RELEVANCE_RANGE_ERROR;
  // A fraction below 1 is the old 0-1 scale ("0.6"), which would silently save as 0.6 percent.
  if (parsed < 1 && !Number.isInteger(parsed)) return MIN_RELEVANCE_SCALE_ERROR;
  return undefined;
};

/**
 * Full precision, unlike `microUsdToUsdInput`: a saved ceiling can be sub-cent (e.g. $0.004), and
 * `toFixed(2)` would seed the field with "0.00", which then fails the "above $0" range check and
 * blocks Save, or rounds up and saves a different ceiling than the one on screen. Micro-USD is an
 * integer, so `String` on the quotient is exact - JS renders the shortest round-tripping decimal.
 */
const microUsdToUsdDraftInput = (micro: number): string => String(micro / 1_000_000);

/** Spend is routinely a fraction of a cent, so two decimals would render every run as $0.00. */
const formatSpend = (micro: number): string => `$${(micro / 1_000_000).toFixed(4)}`;

const MICRO_USD_PER_CENT = 10_000;

/** A ceiling is a setting, not a tally: whole cents read as money, a sub-cent one keeps its precision. */
const formatCeiling = (micro: number): string =>
  micro >= MICRO_USD_PER_CENT && micro % MICRO_USD_PER_CENT === 0
    ? `$${microUsdToUsdInput(micro)}`
    : formatSpend(micro);

/** Approximate ceiling on runs per month; an hourly retry can carry one extra run across a month boundary. */
const MAX_RUNS_PER_MONTH: Record<Exclude<ResearchScheduleCadence, 'off'>, number> = {
  daily: 31,
  weekly: 5,
  monthly: 1,
};

const pluralize = (count: number, singular: string, plural = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : plural}`;

const emptyDraft = (): ConfigDraft => ({
  name: '',
  source: 'search',
  feedUrl: '',
  query: '',
  model: '',
  // Seeded from the shared constants rather than hardcoded, so the form's idea of a default and the
  // normalizer's can never drift apart.
  maxResults: String(RESEARCH_MAX_RESULTS_DEFAULT),
  maxProposals: String(RESEARCH_MAX_PROPOSALS_DEFAULT),
  recencyDays: '',
  minRelevance: relevanceToPercentText(RESEARCH_MIN_RELEVANCE_DEFAULT),
  minRelevanceBase: relevanceBase(RESEARCH_MIN_RELEVANCE_DEFAULT),
  costCeilingUsd: microUsdToUsdInput(RESEARCH_COST_CEILING_MICRO_USD_DEFAULT),
  trustedDomains: [],
  autoAdmitTrusted: false,
  maxAutoAdmits: String(RESEARCH_MAX_AUTO_ADMITS_DEFAULT),
  reviewDomains: [],
  unlistedSources: 'review',
  blockedDomains: [],
  itemRules: [],
  proposedTags: '',
  cadence: 'off',
  reviewBacklogLimit: String(RESEARCH_REVIEW_BACKLOG_LIMIT_DEFAULT),
});

const draftFromConfig = (config: IDataLakeResearchConfigResponse): ConfigDraft => {
  // A response from a server that predates the tiers carries only `allowedDomains`; the upgrader
  // applies the same mapping the migration does, so the form shows the restriction that is in force.
  const { trustedDomains, reviewDomains, unlistedSources, autoAdmitTrusted, maxAutoAdmits } =
    upgradeLegacyResearchLevers(config);
  return {
    name: config.name,
    source: config.source ?? 'search',
    feedUrl: config.feedUrl ?? '',
    query: config.query,
    model: config.model ?? '',
    maxResults: String(config.maxResults),
    maxProposals: String(config.maxProposals),
    recencyDays: config.recencyDays == null ? '' : String(config.recencyDays),
    minRelevance: relevanceToPercentText(config.minRelevance),
    minRelevanceBase: relevanceBase(config.minRelevance),
    costCeilingUsd: microUsdToUsdDraftInput(config.costCeilingMicroUsd),
    trustedDomains: [...trustedDomains],
    autoAdmitTrusted,
    maxAutoAdmits: String(maxAutoAdmits),
    reviewDomains: [...reviewDomains],
    unlistedSources,
    blockedDomains: [...config.blockedDomains],
    itemRules: (config.itemRules ?? []).map(rule => ({ condition: rule.condition, action: rule.action })),
    proposedTags: config.proposedTags.join(', '),
    // A config saved before this feature carries neither field on the wire - read that as off/default
    // rather than leaving the form blank.
    cadence: config.cadence ?? 'off',
    reviewBacklogLimit: String(config.reviewBacklogLimit ?? RESEARCH_REVIEW_BACKLOG_LIMIT_DEFAULT),
  };
};

const parseList = (value: string): string[] =>
  value
    .split(/[\n,]/)
    .map(entry => entry.trim())
    .filter(Boolean);

/** Blank means "unset", which for a nullable lever is null (clear it) and never 0. */
const parseNullableNumber = (value: string): number | null => {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Blank falls back to the shared default rather than sending NaN at the server - and blank has to
 * be tested BEFORE `Number`, because `Number('')` is 0 and 0 is finite. The server clamps rather
 * than rejects, so a cleared field would otherwise submit a silently wrong lever: 0 relevance is
 * "propose everything", the opposite of what clearing that field reaches for, and a 0 ceiling
 * clamps to 1 micro-USD and stops the run having judged nothing.
 */
const parseNumber = (value: string, fallback: number): number => {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : fallback;
};

type DraftErrors = Partial<Record<keyof ConfigDraft, string>>;

/**
 * The server clamps an out-of-range lever rather than refusing it, so without this check a typo
 * saves a different config than the one on screen (a $99 ceiling stored as $5.00, -7 days stored as
 * "no limit"). Blank is valid wherever `draftToInput` gives blank a meaning.
 */
const rangeError = (
  value: string,
  { min, max, integer, message }: { min: number; max: number; integer: boolean; message: string }
): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return message;
  if (integer && !Number.isInteger(parsed)) return message;
  return undefined;
};

const costCeilingLimitUsd = RESEARCH_COST_CEILING_MICRO_USD_LIMIT / 1_000_000;

const isHttpUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/** Row index -> index of the earlier row with the same rule (the server merges them, so a row would vanish). */
const duplicateRuleRows = (rules: readonly ItemRuleDraft[]): Map<number, number> => {
  const firstByKey = new Map<string, number>();
  const duplicates = new Map<number, number>();
  rules.forEach((rule, index) => {
    if (!cleanResearchItemRuleCondition(rule.condition)) return;
    const key = researchItemRuleKey(rule);
    const first = firstByKey.get(key);
    if (first === undefined) firstByKey.set(key, index);
    else duplicates.set(index, first);
  });
  return duplicates;
};

/** Rules that will be saved: distinct and non-empty after cleaning. Invisible-only rows do not count. */
const distinctRuleCount = (rules: readonly ItemRuleDraft[]): number =>
  new Set(rules.filter(rule => cleanResearchItemRuleCondition(rule.condition)).map(rule => researchItemRuleKey(rule)))
    .size;

const validateDraft = (draft: ConfigDraft): DraftErrors => {
  const errors: DraftErrors = {
    // A blank address is a missing field (see `missingRequired`), not an error shown on a fresh form.
    feedUrl:
      draft.source === 'feed' && draft.feedUrl.trim() && !isHttpUrl(draft.feedUrl.trim())
        ? 'Enter a full address starting with http:// or https://.'
        : undefined,
    maxResults: rangeError(draft.maxResults, {
      min: 1,
      max: RESEARCH_MAX_RESULTS_LIMIT,
      integer: true,
      message: `Enter a whole number from 1 to ${RESEARCH_MAX_RESULTS_LIMIT}.`,
    }),
    maxProposals: rangeError(draft.maxProposals, {
      min: 1,
      max: RESEARCH_MAX_PROPOSALS_LIMIT,
      integer: true,
      message: `Enter a whole number from 1 to ${RESEARCH_MAX_PROPOSALS_LIMIT}.`,
    }),
    recencyDays: rangeError(draft.recencyDays, {
      min: 1,
      max: RESEARCH_RECENCY_DAYS_LIMIT,
      integer: true,
      message: `Enter a whole number of days from 1 to ${RESEARCH_RECENCY_DAYS_LIMIT}, or leave blank.`,
    }),
    minRelevance: minRelevanceError(draft),
    costCeilingUsd: rangeError(draft.costCeilingUsd, {
      // The server floors the ceiling at 1 micro-USD; anything that rounds below it is not a ceiling.
      min: 0.000001,
      max: costCeilingLimitUsd,
      integer: false,
      message: `Enter an amount above $0 and up to $${microUsdToUsdInput(RESEARCH_COST_CEILING_MICRO_USD_LIMIT)}.`,
    }),
    maxAutoAdmits:
      draft.autoAdmitTrusted && draft.trustedDomains.length > 0
        ? rangeError(draft.maxAutoAdmits, {
            min: 1,
            max: RESEARCH_MAX_AUTO_ADMITS_LIMIT,
            integer: true,
            message: `Enter a whole number from 1 to ${RESEARCH_MAX_AUTO_ADMITS_LIMIT}.`,
          })
        : undefined,
    reviewBacklogLimit: rangeError(draft.reviewBacklogLimit, {
      min: 1,
      max: RESEARCH_REVIEW_BACKLOG_LIMIT_MAX,
      integer: true,
      message: `Enter a whole number from 1 to ${RESEARCH_REVIEW_BACKLOG_LIMIT_MAX}.`,
    }),
  };
  if (
    draft.itemRules.some(
      rule => cleanResearchItemRuleCondition(rule.condition).length > RESEARCH_ITEM_RULE_CONDITION_MAX_CHARS
    )
  ) {
    errors.itemRules = `Keep each rule to ${RESEARCH_ITEM_RULE_CONDITION_MAX_CHARS} characters or fewer.`;
  } else if (duplicateRuleRows(draft.itemRules).size > 0) {
    errors.itemRules = 'Remove the repeated rules.';
  } else if (distinctRuleCount(draft.itemRules) > RESEARCH_ITEM_RULES_MAX) {
    errors.itemRules = `Keep to ${RESEARCH_ITEM_RULES_MAX} rules or fewer.`;
  }
  // Ignoring other sites with nothing listed would ignore every result.
  if (draft.unlistedSources === 'drop' && draft.trustedDomains.length === 0 && draft.reviewDomains.length === 0) {
    errors.unlistedSources = 'To skip sites not on any list, add at least one site to Always use or Ask me first.';
  }
  return Object.fromEntries(Object.entries(errors).filter(([, message]) => message)) as DraftErrors;
};

const STOPS_NOW_NOTICE = 'Saved. Runs in progress stop adding results from removed or disabled sites now.';
const NEXT_RUN_NOTICE = 'Saved. This applies from the next run.';

/** What a save changes about auto-admit, split by when it takes effect on a run already in progress. */
const autoAdmitTimingNotice = (before: ConfigDraft, after: ResearchConfigInput): string | null => {
  const sites = (list: string[]) => new Set(list.map(normalizeDomainEntry));
  const added = (previous: Set<string>, next: Set<string>) => [...next].some(site => !previous.has(site));
  const wasOn = before.autoAdmitTrusted && before.trustedDomains.length > 0;
  const nowOn = after.autoAdmitTrusted;
  const oldTrusted = sites(before.trustedDomains);
  const newTrusted = sites(after.trustedDomains ?? []);
  // Only narrowing changes reach a running run: off, a removed trusted site, or a site newly
  // blocked or sent to review.
  const stopsNow =
    wasOn &&
    (!nowOn ||
      added(newTrusted, oldTrusted) ||
      added(sites(before.blockedDomains), sites(after.blockedDomains ?? [])) ||
      added(sites(before.reviewDomains), sites(after.reviewDomains ?? [])));
  const startsLater =
    nowOn && (!wasOn || added(oldTrusted, newTrusted) || parseNumber(before.maxAutoAdmits, 0) !== after.maxAutoAdmits);
  if (stopsNow && startsLater) return `${STOPS_NOW_NOTICE} ${NEXT_RUN_NOTICE.replace('Saved. ', '')}`;
  if (stopsNow) return STOPS_NOW_NOTICE;
  return startsLater ? NEXT_RUN_NOTICE : null;
};

const draftToInput = (draft: ConfigDraft): ResearchConfigInput => ({
  name: draft.name.trim(),
  source: draft.source,
  feedUrl: draft.source === 'feed' ? draft.feedUrl.trim() : null,
  query: draft.query.trim(),
  model: draft.model.trim() || null,
  maxResults: parseNumber(draft.maxResults, RESEARCH_MAX_RESULTS_DEFAULT),
  maxProposals: parseNumber(draft.maxProposals, RESEARCH_MAX_PROPOSALS_DEFAULT),
  recencyDays: parseNullableNumber(draft.recencyDays),
  minRelevance: minRelevanceFromDraft(draft),
  costCeilingMicroUsd: Math.round(
    parseNumber(draft.costCeilingUsd, RESEARCH_COST_CEILING_MICRO_USD_DEFAULT / 1_000_000) * 1_000_000
  ),
  trustedDomains: draft.trustedDomains,
  // An empty trusted list leaves nothing to trust, so the switch cannot be on with it.
  autoAdmitTrusted: draft.autoAdmitTrusted && draft.trustedDomains.length > 0,
  maxAutoAdmits: parseNumber(draft.maxAutoAdmits, RESEARCH_MAX_AUTO_ADMITS_DEFAULT),
  reviewDomains: draft.reviewDomains,
  unlistedSources: draft.unlistedSources,
  blockedDomains: draft.blockedDomains,
  itemRules: draft.itemRules
    .map(rule => ({ condition: cleanResearchItemRuleCondition(rule.condition), action: rule.action }))
    .filter(rule => rule.condition),
  proposedTags: parseList(draft.proposedTags),
  cadence: draft.cadence,
  reviewBacklogLimit: parseNumber(draft.reviewBacklogLimit, RESEARCH_REVIEW_BACKLOG_LIMIT_DEFAULT),
});

const SITE_LIST_FIELDS = ['trustedDomains', 'reviewDomains', 'blockedDomains'] as const;
type SiteListField = (typeof SITE_LIST_FIELDS)[number];

const sameSiteList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** The site lists the form changed from what it opened with; the others may have moved since (card moves). */
const editedSiteLists = (draft: ConfigDraft, baseline: ConfigDraft): SiteListField[] =>
  SITE_LIST_FIELDS.filter(field => !sameSiteList(draft[field], baseline[field]));

/** The draft as the server would see it: lists the form did not touch come from the saved config. */
const withSavedSiteLists = (draft: ConfigDraft, baseline: ConfigDraft, saved: ConfigDraft | undefined): ConfigDraft => {
  if (!saved) return draft;
  const edited = new Set(editedSiteLists(draft, baseline));
  const next = { ...draft };
  for (const field of SITE_LIST_FIELDS) if (!edited.has(field)) next[field] = saved[field];
  return next;
};

/** The proposal limit also bounds auto-admits (they are proposals first), so the lower number wins. */
const autoAdmitCapHint = (cap: string, proposalLimit: string): string => {
  const capValue = parseNumber(cap, RESEARCH_MAX_AUTO_ADMITS_DEFAULT);
  const limitValue = parseNumber(proposalLimit, RESEARCH_MAX_PROPOSALS_DEFAULT);
  return capValue > limitValue
    ? `Up to ${limitValue} per run; the proposal limit applies.`
    : `Up to ${capValue} per run.`;
};

const PRESET_LABEL: Record<ResearchPresetId, string> = {
  quick: 'Quick',
  standard: 'Standard',
  deep: 'Deep',
};

/**
 * A preset's model as the draft holds it: '' (the default judge) when this deployment does not offer
 * it. While the catalog is still loading nothing can be ruled out, so the preset's model is kept; a
 * catalog that failed to load or came back empty offers nothing.
 */
const presetDraftModel = (
  preset: ResearchPreset,
  offered: ReadonlyMap<string, string>,
  modelsLoading: boolean
): string => (preset.model && (modelsLoading || offered.has(preset.model)) ? preset.model : '');

const applyPreset = (
  draft: ConfigDraft,
  id: ResearchPresetId,
  offered: ReadonlyMap<string, string>,
  modelsLoading: boolean
): ConfigDraft => {
  // Re-picking the preset already in effect must not rewrite "1" as "1.00" and read as an unsaved edit.
  if (matchingPreset(draft, offered, modelsLoading) === id) return draft;
  const preset = RESEARCH_PRESETS[id];
  return {
    ...draft,
    model: presetDraftModel(preset, offered, modelsLoading),
    maxResults: String(preset.maxResults),
    maxProposals: String(preset.maxProposals),
    costCeilingUsd: microUsdToUsdDraftInput(preset.costCeilingMicroUsd),
  };
};

/**
 * The preset whose levers the draft would save, or null for Custom. Compared on what `draftToInput`
 * would submit, so "0.050" and "0.05" are the same ceiling and a blank model is the default judge.
 */
const matchingPreset = (
  draft: ConfigDraft,
  offered: ReadonlyMap<string, string>,
  modelsLoading: boolean
): ResearchPresetId | null => {
  const input = draftToInput(draft);
  const judge = input.model || RESEARCH_RELEVANCE_MODEL_DEFAULT;
  return (
    RESEARCH_PRESET_IDS.find(id => {
      const preset = RESEARCH_PRESETS[id];
      return (
        judge === (presetDraftModel(preset, offered, modelsLoading) || RESEARCH_RELEVANCE_MODEL_DEFAULT) &&
        input.maxResults === preset.maxResults &&
        input.maxProposals === preset.maxProposals &&
        input.costCeilingMicroUsd === preset.costCeilingMicroUsd
      );
    }) ?? null
  );
};

/** Whether a lever rendered inside Advanced that no preset sets differs from a new config's, so folding it would hide a saved choice. */
const hasNonPresetLeverSet = (draft: ConfigDraft): boolean => {
  const pick = ({
    recencyDays,
    minRelevance,
    itemRules,
    proposedTags,
    reviewBacklogLimit,
    cadence,
  }: ResearchConfigInput) =>
    JSON.stringify([
      recencyDays,
      minRelevance,
      itemRules,
      proposedTags,
      // Only rendered with a schedule, so it cannot be the reason to unfold an unscheduled config.
      cadence === 'off' ? null : reviewBacklogLimit,
    ]);
  return pick(draftToInput(draft)) !== pick(draftToInput(emptyDraft()));
};

const presetSummary = (
  id: ResearchPresetId,
  offered: ReadonlyMap<string, string>,
  modelsLoading: boolean,
  defaultModelLabel: string,
  source: ResearchSource
): string => {
  const preset = RESEARCH_PRESETS[id];
  const model = presetDraftModel(preset, offered, modelsLoading);
  return (
    `${model ? (offered.get(model) ?? model) : defaultModelLabel} judge \u00b7 up to ` +
    `${source === 'feed' ? pluralize(preset.maxResults, 'feed item') : pluralize(preset.maxResults, 'search result')} and ${pluralize(preset.maxProposals, 'proposal')} ` +
    `per run \u00b7 ${formatCeiling(preset.costCeilingMicroUsd)} ceiling`
  );
};

const RUN_STATUS_COLOR = {
  queued: 'neutral',
  running: 'primary',
  completed: 'success',
  failed: 'danger',
  /** Not a stored status - see `runStateLabel`. Warning, not danger: nothing was lost, it stopped. */
  abandoned: 'warning',
} as const;

/**
 * Why a run stopped early, in the reviewer's terms. A stop reason is usually not a failure - it is
 * the lever that fired, and naming the lever is what makes it obvious which one to raise. The
 * exception is `judge_unavailable`, which the run records as `failed`.
 */
const STOP_REASON_LABEL = {
  exhausted: 'Went through every search result',
  cost_ceiling: 'Stopped at the cost ceiling for one run. Raise Cost ceiling in Advanced settings to check more.',
  proposal_limit: 'Reached the proposals limit for one run. Raise Proposals per run in Advanced settings to see more.',
  time_budget: 'Stopped at the time limit for one run. The rest are checked next run.',
  judge_unavailable: 'Stopped because the relevance judge was unavailable. No setting applies. Try again later.',
} as const;

const LIMIT_STOP_REASONS: ReadonlySet<string> = new Set(['proposal_limit', 'cost_ceiling', 'time_budget']);

const hitLimit = (run: IDataLakeResearchRunDocument): boolean =>
  runStateLabel(run) === 'completed' && !!run.stopReason && LIMIT_STOP_REASONS.has(run.stopReason);

/** The status chip in words. A completed run that hit a limit says so; `abandoned` is a run that stopped without settling. */
export const runStatusWord = (run: IDataLakeResearchRunDocument): string => {
  const state = runStateLabel(run);
  if (state === 'abandoned') return 'Did not finish';
  if (state === 'completed') return hitLimit(run) ? 'Reached limit' : 'Finished';
  return { queued: 'Queued', running: 'Running', failed: 'Failed' }[state];
};

/** Hitting a limit is a setting working as intended, so it is not shown as the green of a full pass. */
export const runStatusColor = (
  run: IDataLakeResearchRunDocument
): (typeof RUN_STATUS_COLOR)[keyof typeof RUN_STATUS_COLOR] =>
  hitLimit(run) ? 'neutral' : RUN_STATUS_COLOR[runStateLabel(run)];

const isFeedRun = (run: IDataLakeResearchRunDocument): boolean => run.levers.source === 'feed';

const stopReasonLabel = (run: IDataLakeResearchRunDocument, reason: keyof typeof STOP_REASON_LABEL): string =>
  reason === 'exhausted' && isFeedRun(run) ? 'Went through every new feed item' : STOP_REASON_LABEL[reason];

/** The panel's name for each lever a drop bucket can point at, and how to show the value the run used. */
const DROP_LEVER_NOUN: Partial<
  Record<
    keyof ResearchRunLevers,
    { label: string; value?: (levers: IDataLakeResearchRunDocument['levers']) => string; inSiteLists?: boolean }
  >
> = {
  minRelevance: { label: 'Minimum relevance', value: levers => relevanceToPercentLabel(levers.minRelevance) },
  blockedDomains: { label: 'Never use', inSiteLists: true },
  unlistedSources: {
    label: 'Sites not on any list',
    value: levers => (levers.unlistedSources === 'drop' ? 'Skip' : 'Ask me first'),
    inSiteLists: true,
  },
  itemRules: { label: 'Item rules' },
};

const FOCUS_LEVER_TEST_ID = {
  minRelevance: 'datalake-research-min-relevance-input',
  blockedDomains: 'research-sites-blocked-input',
  unlistedSources: 'research-sites-unlisted-select',
  itemRules: 'datalake-research-rule-add',
  costCeilingMicroUsd: 'datalake-research-cost-ceiling-input',
  maxProposals: 'datalake-research-max-proposals-input',
} as const;
type FocusLever = keyof typeof FOCUS_LEVER_TEST_ID;

// These render under Which sites to use, outside Advanced, so focusing them needs no unfold.
const SITE_LIST_FOCUS_LEVERS: ReadonlySet<FocusLever> = new Set(['blockedDomains', 'unlistedSources']);

const DROP_HINT_VERB = { raise: 'Raise', lower: 'Lower', edit_list: 'Check' } as const;

/**
 * A drop hint is worth showing when the run proposed nothing, or when one bucket explains at least
 * half of everything the run counted. One dropped item on a healthy run is noise.
 */
export const dropHintWorthShowing = (totals: IDataLakeResearchRunDocument['totals'], topCount: number): boolean => {
  const kept = totals.proposed ?? 0;
  if (kept === 0) return true;
  let denominator = kept;
  for (const key of Object.keys(RESEARCH_DROP_REASONS) as ResearchDropBucket[]) denominator += totals[key] ?? 0;
  return topCount >= 3 && topCount * 2 >= denominator;
};

/**
 * One line for the run's largest drop bucket, naming the setting that explains it and the value the
 * run actually used. Null when nothing was dropped or the largest bucket has no setting to point at.
 */
const runDropHintParts = (
  run: IDataLakeResearchRunDocument
): { text: string; lever: keyof ResearchRunLevers } | null => {
  // The breaker sweep counts source drops that no setting explains, and the stop line already says so.
  if (run.stopReason === 'judge_unavailable') return null;
  const { totals } = run;
  let top: ResearchDropBucket | null = null;
  let topCount = 0;
  for (const key of Object.keys(RESEARCH_DROP_REASONS) as ResearchDropBucket[]) {
    const count = totals[key] ?? 0;
    if (count > topCount) {
      top = key;
      topCount = count;
    }
  }
  if (!top || !dropHintWorthShowing(totals, topCount)) return null;
  // A run stored before the split counts both source drops in filteredBySource, so it cannot name one list.
  if (top === 'filteredBySource' && totals.unlistedDropped === undefined) return null;
  // filteredBySource also counts URLs with no usable host, which the Never list cannot explain when empty.
  if (top === 'filteredBySource' && !run.levers.blockedDomains?.length) return null;
  const { lever, direction, reason } = RESEARCH_DROP_REASONS[top];
  const noun = lever ? DROP_LEVER_NOUN[lever] : undefined;
  if (!lever || !direction || !noun) return null;
  const value = noun.value ? ` (${noun.value(run.levers)})` : '';
  const tail = direction === 'lower' ? ' to keep more' : '';
  const where = noun.inSiteLists ? 'under Which sites to use' : 'in Advanced settings';
  return { text: `${reason} ${DROP_HINT_VERB[direction]} ${noun.label}${value} ${where}${tail}.`, lever };
};

const runDropHint = (run: IDataLakeResearchRunDocument): string | null => runDropHintParts(run)?.text ?? null;

/** The form field a run row's "Adjust settings" should land on: the hinted lever, else the lever a stop reason names. */
const runFocusLever = (run: IDataLakeResearchRunDocument): FocusLever | undefined => {
  const hinted = runDropHintParts(run)?.lever;
  if (hinted && hinted in FOCUS_LEVER_TEST_ID) return hinted as FocusLever;
  if (run.stopReason === 'cost_ceiling') return 'costCeilingMicroUsd';
  if (run.stopReason === 'proposal_limit') return 'maxProposals';
  return undefined;
};

/** When a run actually began, falling back to when it was queued - the time its history row shows. */
const runStartedAt = (run: IDataLakeResearchRunDocument): Date | string => run.startedAt ?? run.createdAt;

export const formatWhen = (value: Date | string | null | undefined): string => {
  if (!value) return 'not yet';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  // Minutes precision reads cleaner in the UI; seconds are noise here.
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
  });
};

/** The Schedule select's own copy - what a manager picks, not what the card later reports. */
const CADENCE_OPTION_LABEL: Record<ResearchScheduleCadence, string> = {
  off: 'Off (Run now only)',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
};

/** How the schedule line on a config card names its own cadence. No entry for `off` - that line
 *  never renders for an off config. */
const SCHEDULE_CADENCE_LABEL: Record<Exclude<ResearchScheduleCadence, 'off'>, string> = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
};

/** "Tue 3 Dec": a schedule slot is a day, and the clock time is noise on a card. */
const formatNextRun = (value: Date | string | null | undefined): string => {
  if (!value) return 'when you save a schedule';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
};

/** A config saved before this feature carries neither field on the wire. */
const configCadence = (config: IDataLakeResearchConfigResponse): ResearchScheduleCadence => config.cadence ?? 'off';
const configReviewBacklogLimit = (config: IDataLakeResearchConfigResponse): number =>
  config.reviewBacklogLimit ?? RESEARCH_REVIEW_BACKLOG_LIMIT_DEFAULT;

/** Why the scheduler skipped a tick, in the manager's terms. No entry for `review_backlog` - the
 *  held line above already covers that reason, and repeating it here would say the same thing twice. */
const SCHEDULE_SKIP_LABEL: Partial<Record<ResearchScheduleSkipReason, string>> = {
  run_in_progress: 'another run was in progress',
  daily_cap: 'the lake reached its daily run limit',
  insufficient_credits: 'the lake owner did not have enough credits',
  lake_inactive: 'the data lake is not active',
  spend_frozen: 'spending is paused for the lake owner',
  schedule_paused: 'the schedule was paused',
};

/**
 * The one line a config card shows for what the scheduler did the last time this config came due.
 * Null when there is nothing worth a separate line: a `started` tick needs no comment, and a
 * `review_backlog` skip is already the held line above, and a `schedule_paused` skip is the Paused line.
 */
const scheduleOutcomeMessage = (
  outcome: ResearchScheduleOutcome | null | undefined
): { text: string; color: 'danger' | 'neutral' } | null => {
  if (!outcome) return null;
  if (outcome.outcome === 'failed') return { text: outcome.error, color: 'danger' };
  if (outcome.outcome === 'skipped' && outcome.reason !== 'review_backlog' && outcome.reason !== 'schedule_paused') {
    return {
      text: `Last scheduled run was skipped: ${SCHEDULE_SKIP_LABEL[outcome.reason]}. It will be retried in about an hour.`,
      color: 'neutral',
    };
  }
  return null;
};

/**
 * How many of this config's most recent PERIODIC runs failed in a row, counting from the newest.
 * Stops at the first non-failure, so one bad run sandwiched between two good ones reads as zero -
 * this is a "something is still broken" signal, not a lifetime failure tally.
 */
const trailingScheduledFailures = (
  configId: string,
  runs: IDataLakeResearchRunDocument[] | undefined
): { count: number; lastError: string | null } => {
  const periodic = (runs ?? [])
    .filter(run => run.configId === configId && run.trigger === 'periodic')
    .sort((a, b) => new Date(runStartedAt(b)).getTime() - new Date(runStartedAt(a)).getTime());
  let count = 0;
  for (const run of periodic) {
    if (run.status !== 'failed') break;
    count++;
  }
  return { count, lastError: count > 0 ? (periodic[0].error ?? null) : null };
};

/** The failure line: how many scheduled runs failed in a row, and why the newest did. */
const scheduledFailureText = (count: number, lastError: string | null): string => {
  const head = count === 1 ? 'Last scheduled run failed' : `Last ${count} scheduled runs failed`;
  if (!lastError) return head;
  return count === 1 ? `${head}: ${lastError}` : `${head}. The latest: ${lastError}`;
};

/**
 * How a run's state reads on its card. `abandoned` is not a stored status: it is a non-terminal row
 * past the stale bound, which nothing will ever settle, so reporting it as `running` would promise
 * work that is not happening. The server already ignores these rows when it counts active runs.
 */
const runStateLabel = (run: IDataLakeResearchRunDocument): keyof typeof RUN_STATUS_COLOR =>
  run.status !== 'completed' && run.status !== 'failed' && !isResearchRunInFlight(run) ? 'abandoned' : run.status;

/**
 * Why every hit that was NOT proposed was dropped, in the order a reader asks about them: cheapest
 * rejection first. Keyed by `ResearchRunTotals` minus the two counts that are not drops, so adding a
 * new drop bucket to the shared type fails THIS file to compile rather than silently vanishing from
 * the only place a manager can see it.
 */
const DROP_REASON_LABEL: Record<
  Exclude<keyof ResearchRunTotals, 'searchHits' | 'proposed' | 'autoAdmitted' | 'autoAdmitSkipped' | 'reviewedByRule'>,
  string
> = {
  filteredBySource: 'on your Never use list',
  unlistedDropped: 'from sites not on any list (set to Skip)',
  unresolvedRedirect: 'search link never revealed its site (skipped; usually clears on the next run)',
  blockedByRule: 'blocked by an item rule',
  belowRelevance: 'below the relevance floor',
  judgeFailed: 'could not be judged (the model call failed)',
  alreadyInLake: 'already in the lake',
  duplicatePending: 'already awaiting review',
  suppressedByTombstone: 'previously declined',
  unusableSource: 'unusable source',
  fetchFailed: 'could not be fetched',
  notJudged: 'not judged (the judge was unavailable, so the run stopped)',
};

/**
 * Which saved configuration produced this run. A lake can hold twenty of them, so a history that
 * only says "completed" cannot be read at all. Falls back to the query SNAPSHOTTED on the run rather
 * than the live config's: a config is editable and deletable, and the point of the history is what
 * actually ran.
 */
const runConfigLabel = (
  run: IDataLakeResearchRunDocument,
  configById: Map<string, IDataLakeResearchConfigResponse>
): string => configById.get(run.configId)?.name || run.levers.query || 'Deleted configuration';

/**
 * The one-line account of where a finished run's search hits went. Only non-zero buckets are
 * listed: a run that proposed 3 of 10 hits should say WHICH filter ate the other 7, and padding
 * the line with seven zeroes is how that gets lost.
 */
const runOutcomeSummary = (run: IDataLakeResearchRunDocument): string => {
  const { totals } = run;
  const feedRun = isFeedRun(run);
  const parts: string[] = [
    feedRun ? pluralize(totals.searchHits, 'new item') : `${totals.searchHits} found`,
    `${totals.proposed} proposed`,
  ];
  // Sub-counts of "proposed", not drops: the rule's own result, shown so a manager sees what it did.
  if (totals.autoAdmitted > 0) parts.push(`${totals.autoAdmitted} added automatically`);
  if (totals.autoAdmitSkipped > 0) parts.push(`${totals.autoAdmitSkipped} trusted, not added automatically`);
  if (totals.reviewedByRule > 0) parts.push(`${totals.reviewedByRule} sent to review by a rule`);
  for (const [key, label] of Object.entries(DROP_REASON_LABEL)) {
    const count = totals[key as keyof ResearchRunTotals];
    // A run stored before the split has no unlistedDropped, and its filteredBySource counts both drops.
    const text =
      key === 'filteredBySource' && totals.unlistedDropped === undefined ? 'blocked by your site lists' : label;
    if ((count ?? 0) > 0) parts.push(`${count} ${text}`);
  }
  // Not a totals bucket: a waiting item has had no outcome yet.
  if (feedRun && (run.feedBacklog ?? 0) > 0) parts.push(`${run.feedBacklog} waiting`);
  return parts.join(' \u00b7 ');
};

/**
 * Every bucket a candidate can only reach after a successful score: must stay in sync with the
 * post-judgment branches of `executeResearchRun` (b4m-core/services/src/dataLakeResearchService).
 * Keyed like `DROP_REASON_LABEL`, so a new `ResearchRunTotals` field fails the build until it is
 * placed here or excluded.
 */
const JUDGED_BUCKETS: Record<
  Exclude<
    keyof ResearchRunTotals,
    | 'searchHits'
    | 'filteredBySource'
    | 'unlistedDropped'
    | 'unresolvedRedirect'
    | 'judgeFailed'
    | 'notJudged'
    | 'autoAdmitted'
    | 'autoAdmitSkipped'
    | 'reviewedByRule'
  >,
  true
> = {
  belowRelevance: true,
  blockedByRule: true,
  fetchFailed: true,
  proposed: true,
  duplicatePending: true,
  alreadyInLake: true,
  suppressedByTombstone: true,
  unusableSource: true,
};

/** Names the judge model on a run's meta line, or null when the judge never ran. */
const judgeLabel = (run: IDataLakeResearchRunDocument, labels: ReadonlyMap<string, string>): string | null => {
  if (!run.judgeModel) return null;
  const name = labels.get(run.judgeModel) ?? run.judgeModel;
  const { totals } = run;
  const judged = Object.keys(JUDGED_BUCKETS).some(key => (totals[key as keyof ResearchRunTotals] ?? 0) > 0);
  if (judged) return `judged by ${name}`;
  if (totals.judgeFailed > 0) return `judge ${name} unavailable`;
  return null;
};

/**
 * The Research tab (#1682): a lake's saved run configurations, and the history of what they did.
 *
 * Every value on the form is a lever the run provably reads - there are no constants hidden behind
 * this UI. Running one proposes sources into the review queue and writes nothing to the lake; a
 * human still approves each proposal on the Proposals tab, which is the whole point of the split.
 *
 * Pure/presentational - all data and mutations arrive via props - so it needs no
 * QueryClientProvider in tests.
 */
export function DataLakeResearchPanel({
  configs,
  runs,
  isLoading,
  error,
  pendingProposals,
  modelOptions,
  modelsLoading = false,
  defaultModelLabel = 'Default',
  isCreating,
  savingConfigId,
  deletingConfigId,
  startingConfigId,
  onCreate,
  onUpdate,
  onDelete,
  onStartRun,
  onDirtyChange,
  onReviewProposals,
  lakeIsDraft = false,
}: DataLakeResearchPanelProps) {
  // null = the form is closed; '' = creating; an id = editing that config.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ConfigDraft>(emptyDraft);
  const [draftBaseline, setDraftBaseline] = useState<ConfigDraft>(emptyDraft);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  // Bumped each time the form opens, so a save settling late can tell whether its own session is still
  // the one on screen. `editingId` cannot: every create is '', and re-editing a row reuses its id.
  const formSession = useRef(0);
  const [formOpenCount, setFormOpenCount] = useState(0);
  const focusLever = useRef<FocusLever | undefined>(undefined);
  const formRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const isDirty = editingId !== null && JSON.stringify(draft) !== JSON.stringify(draftBaseline);
  // The one shared form renders below every config card, so opening it from a card high in the list
  // would otherwise change nothing on screen.
  useEffect(() => {
    if (editingId === null) return;
    let target = focusLever.current
      ? formRef.current?.querySelector<HTMLElement>(`[data-testid="${FOCUS_LEVER_TEST_ID[focusLever.current]}"]`)
      : null;
    // Add rule is disabled at the cap, so land on the first rule instead; with no rule to land on,
    // fall through to Name. Joy sets the `disabled` attribute only after mount, hence the class.
    const isDisabled = (el: HTMLElement) => el.matches(':disabled, .Mui-disabled');
    if (target && isDisabled(target) && focusLever.current === 'itemRules') {
      target = formRef.current?.querySelector<HTMLElement>('[data-testid="datalake-research-rule-condition-0"]');
    }
    if (target && !isDisabled(target)) {
      target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      target.focus({ preventScroll: true });
      return;
    }
    formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    nameInputRef.current?.focus({ preventScroll: true });
  }, [editingId, formOpenCount]);
  // Cleanup reports clean so a dismissed panel cannot leave the host confirming edits that no
  // longer exist. Must stay in sync with DataLakeSettingsModal: it passes `keepMounted` on this
  // panel's TabPanel, because an unmount takes the draft with it.
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  // Age-bounded on purpose: this mirrors the server's own active-run count, so the button unlocks
  // for exactly the lakes a POST would be accepted for rather than staying dead on an abandoned row.
  const activeRun = useMemo(() => (runs ?? []).find(run => isResearchRunInFlight(run)), [runs]);
  const runInFlight = !!activeRun;
  const configById = useMemo(() => new Map((configs ?? []).map(config => [config.id, config])), [configs]);
  const modelLabelById = useMemo(() => new Map(modelOptions.map(option => [option.id, option.label])), [modelOptions]);
  const isResearchModel = useCallback((model: ModelInfo) => modelLabelById.has(model.id), [modelLabelById]);
  // The config's own `lastRunAt` is stamped when the run is queued; the newest run row, when this
  // page has it, carries the time the run began, which is what the history below shows.
  const lastRunAtByConfig = useMemo(() => {
    const latest = new Map<string, Date | string>();
    for (const run of runs ?? []) {
      const at = runStartedAt(run);
      const current = latest.get(run.configId);
      if (!current || new Date(at).getTime() > new Date(current).getTime()) latest.set(run.configId, at);
    }
    return latest;
  }, [runs]);
  const setField = (field: keyof ConfigDraft) => (value: string) => {
    setDraft(prev => ({ ...prev, [field]: value }));
    // Pinning Advanced open stops it folding the moment an error is fixed; fields outside it must not open it.
    if (field !== 'name' && field !== 'query' && field !== 'source' && field !== 'feedUrl' && field !== 'maxAutoAdmits')
      setAdvancedOpen(true);
  };

  const setItemRule = (index: number, patch: Partial<ItemRuleDraft>) => {
    setDraft(prev => ({
      ...prev,
      itemRules: prev.itemRules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    }));
    setAdvancedOpen(true);
  };
  const addItemRule = () => {
    setDraft(prev => ({ ...prev, itemRules: [...prev.itemRules, { condition: '', action: 'review' }] }));
    setAdvancedOpen(true);
  };
  const removeItemRule = (index: number) => {
    setDraft(prev => ({ ...prev, itemRules: prev.itemRules.filter((_, i) => i !== index) }));
    setAdvancedOpen(true);
  };

  const openCreate = () => {
    focusLever.current = undefined;
    setSaveNotice(null);
    setDraft(emptyDraft());
    setDraftBaseline(emptyDraft());
    setAdvancedOpen(false);
    setEditingId('');
    formSession.current += 1;
    setFormOpenCount(count => count + 1);
  };
  const openEdit = (
    config: IDataLakeResearchConfigResponse,
    options: { forceAdvanced?: boolean; focusLever?: FocusLever } = {}
  ) => {
    focusLever.current = options.focusLever;
    setSaveNotice(null);
    const loaded = draftFromConfig(config);
    setDraft(loaded);
    setDraftBaseline(loaded);
    setAdvancedOpen(
      options.forceAdvanced === true ||
        matchingPreset(loaded, modelLabelById, modelsLoading) === null ||
        hasNonPresetLeverSet(loaded)
    );
    setEditingId(config.id);
    formSession.current += 1;
    setFormOpenCount(count => count + 1);
  };
  const closeForm = () => setEditingId(null);

  const submit = async () => {
    const submittedId = editingId;
    if (submittedId === null) return;
    const session = formSession.current;
    const input = draftToInput(draft);
    // An edit sends only the site lists it changed, so a move made elsewhere while the form was open survives.
    const sent: ResearchConfigInput = { ...input };
    if (submittedId) {
      const edited = new Set(editedSiteLists(draft, draftBaseline));
      for (const field of SITE_LIST_FIELDS) if (!edited.has(field)) delete sent[field];
      const saved = configById.get(submittedId);
      if (saved) {
        const effective = withSavedSiteLists(draft, draftBaseline, draftFromConfig(saved));
        sent.autoAdmitTrusted = draft.autoAdmitTrusted && effective.trustedDomains.length > 0;
      }
    }
    try {
      if (submittedId) await onUpdate(submittedId, sent);
      else await onCreate(input);
    } catch {
      // The mutation toasts its own refusal; staying open keeps the draft for a retry.
      return;
    }
    // Only touch the form this save came from: it may have been cancelled, or another opened, meanwhile.
    if (formSession.current === session) {
      setSaveNotice(submittedId ? autoAdmitTimingNotice(draftBaseline, input) : null);
      closeForm();
    }
  };

  if (isLoading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }} data-testid="datalake-research-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }

  if (error) {
    return (
      <Alert color="danger" size="sm" data-testid="datalake-research-error">
        Could not load research configurations for this data lake. Try again shortly.
      </Alert>
    );
  }

  const formOpen = editingId !== null;
  const saveBusy = editingId ? savingConfigId === editingId : !!isCreating;
  const editedConfig = editingId ? configById.get(editingId) : undefined;
  const errors = validateDraft(
    withSavedSiteLists(draft, draftBaseline, editedConfig ? draftFromConfig(editedConfig) : undefined)
  );
  const duplicateRows = duplicateRuleRows(draft.itemRules);
  const missingRequired =
    !draft.name.trim() || !draft.query.trim() || (draft.source === 'feed' && !draft.feedUrl.trim());
  const canSave = !missingRequired && Object.keys(errors).length === 0;
  // A run reads the SAVED config, so running mid-edit would run something other than what is on screen.
  const hasUnsavedEdits = !!editedConfig && JSON.stringify(draft) !== JSON.stringify(draftFromConfig(editedConfig));
  // A saved model this picker no longer lists (retired, disabled, filtered) must still render as
  // selected, or the Select shows blank and a save silently keeps a model nobody can see.
  const orphanModelId = draft.model && !modelLabelById.has(draft.model) ? draft.model : null;
  const activePreset = matchingPreset(draft, modelLabelById, modelsLoading);
  // An error in the advanced section must never be folded out of sight.
  const hasAdvancedErrors = Object.keys(errors).some(
    key => key !== 'feedUrl' && key !== 'unlistedSources' && key !== 'maxAutoAdmits'
  );
  const monthlyCostText =
    draft.cadence !== 'off' && !errors.costCeilingUsd
      ? `Roughly up to ${formatCeiling(
          Math.round(
            parseNumber(draft.costCeilingUsd, RESEARCH_COST_CEILING_MICRO_USD_DEFAULT / 1_000_000) *
              1_000_000 *
              MAX_RUNS_PER_MONTH[draft.cadence]
          )
        )} a month at this schedule.`
      : null;
  // An orphan is only a verdict once the catalog has loaded; before that it would unfold and then refold.
  const showAdvanced = advancedOpen || hasAdvancedErrors || (!!orphanModelId && !modelsLoading);
  const presetSummaryText = activePreset
    ? presetSummary(activePreset, modelLabelById, modelsLoading, defaultModelLabel, draft.source)
    : 'Custom settings. Adjust them under Advanced settings.';

  return (
    <Stack spacing={2} data-testid="datalake-research-panel">
      {saveNotice && (
        <Alert color="success" size="sm" data-testid="datalake-research-save-timing-notice">
          {saveNotice}
        </Alert>
      )}
      <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-help">
        A research run searches the web, or reads a feed, with the settings below and puts what it finds in the
        Proposals queue. Results wait there for your approval, unless a site you list as trusted is set to be added
        automatically. Nothing is ever added because of a relevance score.
      </Typography>

      {!configs?.length && !formOpen && (
        <Stack spacing={1} data-testid="datalake-research-empty">
          <Typography level="body-sm">No research configurations yet.</Typography>
          <Typography level="body-xs" textColor="text.tertiary">
            Save one to describe what this lake should be looking for, then run it whenever you want fresh material.
          </Typography>
        </Stack>
      )}

      {configs?.map(config => {
        const busy = savingConfigId === config.id || deletingConfigId === config.id;
        const unsaved = editingId === config.id && hasUnsavedEdits;
        const cadence = configCadence(config);
        const reviewBacklogLimit = configReviewBacklogLimit(config);
        // Same comparison the scheduler makes, so "held" here always means the scheduler agrees.
        const atOrOverBacklogLimit = pendingProposals !== undefined && pendingProposals >= reviewBacklogLimit;
        const schedulePaused = cadence !== 'off' && config.schedulePaused === true;
        const scheduleOutcome = schedulePaused ? null : scheduleOutcomeMessage(config.lastScheduledOutcome);
        const trailingFailures = trailingScheduledFailures(config.id, runs);
        const cardLists = upgradeLegacyResearchLevers(config);
        return (
          <Box
            key={config.id}
            data-testid="datalake-research-config-row"
            sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'sm', p: 1.5 }}
          >
            <Stack spacing={1}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <Typography level="title-sm" sx={{ flex: 1, minWidth: '10rem' }}>
                  {config.name}
                </Typography>
                <Chip size="sm" variant="soft" data-testid="datalake-research-config-limits">
                  {`Up to ${pluralize(config.maxProposals, 'proposal')} \u00b7 ${formatCeiling(config.costCeilingMicroUsd)} ceiling`}
                </Chip>
              </Stack>
              {config.source === 'feed' && config.feedUrl && (
                <Typography level="body-xs" sx={{ wordBreak: 'break-all' }} data-testid="datalake-research-config-feed">
                  {`Feed: ${feedLabel(config.feedUrl)}`}
                </Typography>
              )}
              <Typography level="body-xs" sx={{ whiteSpace: 'pre-wrap' }} data-testid="datalake-research-config-query">
                {config.query}
              </Typography>
              {config.autoAdmitTrusted === true && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-config-auto-admit">
                  {`Adds trusted results automatically, up to ${config.maxAutoAdmits ?? RESEARCH_MAX_AUTO_ADMITS_DEFAULT} per run`}
                </Typography>
              )}
              {SITE_LIST_KEYS.map(key => {
                const sites = {
                  trusted: cardLists.trustedDomains,
                  review: cardLists.reviewDomains,
                  blocked: config.blockedDomains,
                }[key];
                if (sites.length === 0) return null;
                const { title, color } = SITE_LIST_LABELS[key];
                return (
                  <Stack
                    key={key}
                    direction="row"
                    spacing={0.5}
                    sx={{ flexWrap: 'wrap', rowGap: 0.5, alignItems: 'center' }}
                    data-testid={`research-config-sites-${key}`}
                  >
                    <Typography level="body-xs" textColor="text.tertiary">
                      {`${title}:`}
                    </Typography>
                    {sites.slice(0, 4).map(site => (
                      <Chip key={site} size="sm" variant="soft" color={color}>
                        {site}
                      </Chip>
                    ))}
                    {sites.length > 4 && (
                      <Chip size="sm" variant="outlined" color={color}>
                        {`+${sites.length - 4}`}
                      </Chip>
                    )}
                  </Stack>
                );
              })}
              {(config.itemRules ?? []).length > 0 && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-config-rules">
                  {pluralize((config.itemRules ?? []).length, 'item rule')}
                </Typography>
              )}
              <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-config-model">
                {`Model: ${config.model ? (modelLabelById.get(config.model) ?? config.model) : defaultModelLabel}`}
              </Typography>
              {config.proposedTags.length > 0 && (
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ flexWrap: 'wrap', rowGap: 0.5 }}
                  data-testid="datalake-research-config-tags"
                >
                  {config.proposedTags.map(tag => (
                    <Chip key={tag} size="sm" variant="outlined">
                      {tag}
                    </Chip>
                  ))}
                </Stack>
              )}
              {config.source === 'feed' && config.feedStatus?.current && config.feedStatus.newestPublishedAt && (
                <Typography
                  level="body-xs"
                  textColor="text.tertiary"
                  data-testid="datalake-research-config-feed-newest"
                >
                  {`Newest item seen ${formatWhen(config.feedStatus.newestPublishedAt)}`}
                </Typography>
              )}
              <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-config-last-run">
                {`Last run ${formatWhen(lastRunAtByConfig.get(config.id) ?? config.lastRunAt)}`}
              </Typography>
              {cadence !== 'off' && (
                <>
                  <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-schedule">
                    {schedulePaused
                      ? `Paused. Runs ${SCHEDULE_CADENCE_LABEL[cadence]} when resumed.`
                      : `Runs ${SCHEDULE_CADENCE_LABEL[cadence]}. Next run: ${formatNextRun(config.nextRunAt)}. Held while ${reviewBacklogLimit} or more proposals are waiting.`}
                  </Typography>
                  {lakeIsDraft && !schedulePaused && (
                    <Typography level="body-xs" color="warning" data-testid="datalake-research-schedule-draft">
                      Scheduled runs start when the lake goes live.
                    </Typography>
                  )}
                  {atOrOverBacklogLimit && !schedulePaused && (
                    <Typography level="body-xs" color="warning" data-testid="datalake-research-schedule-held">
                      {`Held: ${pendingProposals} proposals are waiting. Scheduled runs resume when fewer than ${reviewBacklogLimit} are waiting.`}
                      {onReviewProposals && (
                        <>
                          {' '}
                          <Link
                            component="button"
                            type="button"
                            level="body-xs"
                            onClick={onReviewProposals}
                            data-testid="datalake-research-review-proposals-link"
                          >
                            Review proposals
                          </Link>
                        </>
                      )}
                    </Typography>
                  )}
                  {scheduleOutcome && (
                    <Typography
                      level="body-xs"
                      color={scheduleOutcome.color}
                      data-testid="datalake-research-schedule-outcome"
                    >
                      {scheduleOutcome.text}
                    </Typography>
                  )}
                  {trailingFailures.count > 0 && (
                    <Typography level="body-xs" color="danger" data-testid="datalake-research-schedule-failures">
                      {scheduledFailureText(trailingFailures.count, trailingFailures.lastError)}
                    </Typography>
                  )}
                </>
              )}
              <Stack direction="row" spacing={1}>
                <Button
                  size="sm"
                  color="primary"
                  loading={startingConfigId === config.id}
                  // A lake runs one at a time - the server refuses a second, so the button says so
                  // rather than letting a click earn a refusal toast.
                  disabled={busy || runInFlight || unsaved}
                  onClick={() => onStartRun(config.id)}
                  data-testid={`datalake-research-run-btn-${config.id}`}
                >
                  {runInFlight
                    ? activeRun?.configId === config.id
                      ? 'Run in progress'
                      : 'Another run in progress'
                    : unsaved
                      ? 'Save changes to run'
                      : 'Run now'}
                </Button>
                <Button
                  size="sm"
                  variant="outlined"
                  color="neutral"
                  disabled={busy}
                  onClick={() => openEdit(config)}
                  data-testid={`datalake-research-edit-btn-${config.id}`}
                >
                  Edit
                </Button>
                {cadence !== 'off' && (
                  <Button
                    size="sm"
                    variant="outlined"
                    color="neutral"
                    disabled={busy}
                    title={
                      schedulePaused
                        ? 'Start scheduled runs again on the same schedule.'
                        : 'Stop scheduled runs and keep the schedule. Run now still works.'
                    }
                    // The mutation toasts its own refusal; nothing else to do with a rejection here.
                    onClick={() => void onUpdate(config.id, { schedulePaused: !schedulePaused }).catch(() => undefined)}
                    data-testid={`datalake-research-pause-btn-${config.id}`}
                  >
                    {schedulePaused ? 'Resume schedule' : 'Pause schedule'}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="plain"
                  color="danger"
                  loading={deletingConfigId === config.id}
                  onClick={() => onDelete(config.id)}
                  data-testid={`datalake-research-delete-btn-${config.id}`}
                >
                  Delete
                </Button>
              </Stack>
              {atOrOverBacklogLimit && (
                // Shown for every config regardless of cadence: Run now still starts a run, and a
                // person pressing it has decided to spend - this only makes sure they know the queue
                // is already behind, never disables the button over it.
                <Typography level="body-xs" color="warning" data-testid="research-config-run-backlog-warning">
                  {`${pendingProposals} proposals are already waiting for review; this run will add more.`}
                </Typography>
              )}
            </Stack>
          </Box>
        );
      })}

      {formOpen ? (
        <Box
          ref={formRef}
          data-testid="datalake-research-form"
          sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'sm', p: 1.5 }}
        >
          <Stack spacing={1.5}>
            <FormControl size="sm" required>
              <FormLabel>Name</FormLabel>
              <Input
                value={draft.name}
                onChange={e => setField('name')(e.target.value)}
                slotProps={{
                  input: {
                    ref: nameInputRef,
                    'data-testid': 'datalake-research-name-input',
                    maxLength: RESEARCH_CONFIG_NAME_MAX_CHARS,
                  },
                }}
              />
              <FormHelperText data-testid="datalake-research-name-count">
                {`${draft.name.length}/${RESEARCH_CONFIG_NAME_MAX_CHARS}`}
              </FormHelperText>
            </FormControl>

            <FormControl size="sm">
              <FormLabel>Source</FormLabel>
              <Select
                value={draft.source}
                onChange={(_, value) => value && setField('source')(value)}
                slotProps={{ button: { 'data-testid': 'datalake-research-source-select' } }}
              >
                <Option value="search">Web search</Option>
                <Option value="feed">Feed</Option>
              </Select>
            </FormControl>

            {draft.source === 'feed' && (
              <FormControl size="sm" required error={!!errors.feedUrl}>
                <FormLabel>Feed address</FormLabel>
                <Input
                  value={draft.feedUrl}
                  onChange={e => setField('feedUrl')(e.target.value)}
                  placeholder="https://example.com/feed.xml"
                  slotProps={{
                    input: {
                      'data-testid': 'datalake-research-feed-url-input',
                      maxLength: RESEARCH_FEED_URL_MAX_CHARS,
                    },
                  }}
                />
                <FormHelperText data-testid="datalake-research-feed-url-help">
                  {errors.feedUrl ?? 'An RSS or Atom feed. Each run looks only at items it has not seen before.'}
                </FormHelperText>
              </FormControl>
            )}

            <FormControl size="sm" required>
              <FormLabel>{draft.source === 'feed' ? 'Topic' : 'What to look for'}</FormLabel>
              <Textarea
                minRows={2}
                value={draft.query}
                onChange={e => setField('query')(e.target.value)}
                slotProps={{
                  textarea: {
                    'data-testid': 'datalake-research-query-input',
                    maxLength: RESEARCH_CONFIG_QUERY_MAX_CHARS,
                  },
                }}
              />
              <FormHelperText data-testid="datalake-research-query-count">
                {`${draft.source === 'feed' ? 'Each new feed item is judged against this.' : 'Used both as the web search and as the question each result is judged against.'} ${draft.query.length}/${RESEARCH_CONFIG_QUERY_MAX_CHARS}`}
              </FormHelperText>
            </FormControl>

            <SiteListsEditor
              lists={{ trusted: draft.trustedDomains, review: draft.reviewDomains, blocked: draft.blockedDomains }}
              onListChange={(key, values) => {
                const field = { trusted: 'trustedDomains', review: 'reviewDomains', blocked: 'blockedDomains' }[key];
                setDraft(prev => ({ ...prev, [field]: values }));
              }}
              unlistedSources={draft.unlistedSources}
              onUnlistedSourcesChange={value => setDraft(prev => ({ ...prev, unlistedSources: value }))}
              unlistedError={errors.unlistedSources}
              autoAdmitTrusted={draft.autoAdmitTrusted}
              onAutoAdmitTrustedChange={checked => setDraft(prev => ({ ...prev, autoAdmitTrusted: checked }))}
              autoAdmitDetails={
                <>
                  <FormHelperText>
                    A first-time result from a trusted site joins the lake without your approval. Anything you declined
                    before, and every other site, still waits for review. Pages are checked again after the fetch, and
                    the lake owner is recorded as the owner of the file.
                  </FormHelperText>
                  <FormHelperText data-testid="datalake-research-auto-admit-timing-help">
                    Turning this off, or removing a trusted site, stops a run already in progress from adding more.
                    Turning it on, adding sites or changing the limit applies from the next run.
                  </FormHelperText>
                  {draft.autoAdmitTrusted && draft.trustedDomains.length > 0 && (
                    <FormControl size="sm" error={!!errors.maxAutoAdmits} sx={{ mt: 1 }}>
                      <FormLabel>Added automatically per run</FormLabel>
                      <Input
                        type="number"
                        value={draft.maxAutoAdmits}
                        onChange={e => setField('maxAutoAdmits')(e.target.value)}
                        slotProps={{
                          input: {
                            'data-testid': 'datalake-research-auto-admit-cap',
                            min: 1,
                            max: RESEARCH_MAX_AUTO_ADMITS_LIMIT,
                          },
                        }}
                      />
                      <FormHelperText>
                        {errors.maxAutoAdmits ?? autoAdmitCapHint(draft.maxAutoAdmits, draft.maxProposals)}
                      </FormHelperText>
                    </FormControl>
                  )}
                </>
              }
            />

            <FormControl size="sm">
              <FormLabel>Schedule</FormLabel>
              <Select
                value={draft.cadence}
                onChange={(_e, value) => setDraft(prev => ({ ...prev, cadence: value ?? 'off' }))}
                slotProps={{ button: { 'data-testid': 'datalake-research-cadence-select' } }}
              >
                {RESEARCH_SCHEDULE_CADENCES.map(cadence => (
                  <Option key={cadence} value={cadence}>
                    {CADENCE_OPTION_LABEL[cadence]}
                  </Option>
                ))}
              </Select>
              <FormHelperText>
                {draft.cadence === 'off'
                  ? 'Only runs when you press Run now.'
                  : `Also runs automatically, ${SCHEDULE_CADENCE_LABEL[draft.cadence]}.`}
              </FormHelperText>
            </FormControl>

            <FormControl size="sm">
              <FormLabel>Depth and cost</FormLabel>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <ToggleButtonGroup
                  size="sm"
                  value={activePreset}
                  onChange={(_e, value) => {
                    if (!value) return;
                    setDraft(prev => applyPreset(prev, value, modelLabelById, modelsLoading));
                  }}
                  data-testid="datalake-research-preset-picker"
                >
                  {RESEARCH_PRESET_IDS.map(id => (
                    <Button key={id} value={id} data-testid={`datalake-research-preset-${id}`}>
                      {PRESET_LABEL[id]}
                    </Button>
                  ))}
                </ToggleButtonGroup>
                <Button
                  size="sm"
                  variant="plain"
                  color="neutral"
                  onClick={() => setAdvancedOpen(true)}
                  data-testid="datalake-research-customize-btn"
                >
                  Customize
                </Button>
              </Stack>
              <FormHelperText data-testid="datalake-research-preset-summary">{presetSummaryText}</FormHelperText>
            </FormControl>

            <Button
              size="sm"
              variant="plain"
              color="neutral"
              aria-expanded={showAdvanced}
              aria-controls="datalake-research-advanced"
              aria-disabled={hasAdvancedErrors}
              onClick={() => {
                if (!hasAdvancedErrors) setAdvancedOpen(!showAdvanced);
              }}
              sx={{ alignSelf: 'flex-start' }}
              data-testid="datalake-research-advanced-toggle"
            >
              {showAdvanced ? 'Hide advanced settings' : 'Advanced settings'}
            </Button>

            <Stack
              id="datalake-research-advanced"
              spacing={1.5}
              hidden={!showAdvanced}
              // Stack's own display:flex would otherwise win over the hidden attribute.
              sx={{ display: showAdvanced ? 'flex' : 'none' }}
              data-testid="datalake-research-advanced"
            >
              <FormControl size="sm">
                <FormLabel>Relevance model</FormLabel>
                <Button
                  variant="outlined"
                  color="neutral"
                  size="sm"
                  onClick={() => setModelPickerOpen(true)}
                  data-testid="datalake-research-model-select"
                  sx={{ justifyContent: 'flex-start', fontWeight: 'normal' }}
                >
                  {draft.model ? (modelLabelById.get(draft.model) ?? draft.model) : defaultModelLabel}
                </Button>
                {orphanModelId && (
                  <FormHelperText data-testid="datalake-research-model-orphan">
                    {`"${orphanModelId}" is no longer offered for research. Pick another model or use the default.`}
                  </FormHelperText>
                )}
                <FormHelperText>
                  {draft.source === 'feed'
                    ? 'Judges each new feed item.'
                    : 'Judges each search result before it is fetched.'}{' '}
                  A cheaper model costs less per run and reads less carefully.
                </FormHelperText>
                {modelPickerOpen && (
                  <Modal
                    open
                    onClose={() => setModelPickerOpen(false)}
                    sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <ModalDialog
                      data-testid="datalake-research-model-modal"
                      sx={{
                        width: 'min(820px, 92vw)',
                        height: '85vh',
                        maxWidth: '92vw',
                        maxHeight: 'none',
                        p: 0,
                        overflow: 'hidden',
                      }}
                    >
                      <ModalClose data-testid="datalake-research-model-close" />
                      <Box sx={{ overflowY: 'auto', height: '100%', p: 3 }}>
                        <ModelSelection
                          model={(draft.model || RESEARCH_RELEVANCE_MODEL_DEFAULT) as ModelName}
                          setModel={id =>
                            setField('model')(!draft.model && id === RESEARCH_RELEVANCE_MODEL_DEFAULT ? '' : id)
                          }
                          hideManageModels
                          onSelectionComplete={() => setModelPickerOpen(false)}
                          imageModel={false}
                          modelFilter="text"
                          isModelSelectable={isResearchModel}
                          stickyHeader={
                            <Stack direction="row" alignItems="center" spacing={1} sx={{ pr: 5, pb: 1 }}>
                              <Typography level="title-md" sx={{ flex: 1 }}>
                                Relevance model
                              </Typography>
                              <Button
                                size="sm"
                                variant="plain"
                                onClick={() => {
                                  setField('model')('');
                                  setModelPickerOpen(false);
                                }}
                                data-testid="datalake-research-model-use-default"
                              >
                                Use default
                              </Button>
                            </Stack>
                          }
                        />
                      </Box>
                    </ModalDialog>
                  </Modal>
                )}
              </FormControl>

              {draft.cadence !== 'off' && (
                <FormControl size="sm" error={!!errors.reviewBacklogLimit}>
                  <FormLabel>Hold scheduled runs at</FormLabel>
                  <Input
                    type="number"
                    value={draft.reviewBacklogLimit}
                    onChange={e => setField('reviewBacklogLimit')(e.target.value)}
                    endDecorator="pending proposals"
                    slotProps={{
                      input: {
                        'data-testid': 'datalake-research-review-backlog-input',
                        min: 1,
                        max: RESEARCH_REVIEW_BACKLOG_LIMIT_MAX,
                      },
                    }}
                  />
                  <FormHelperText>
                    {errors.reviewBacklogLimit ??
                      `Scheduled runs skip while the review queue is at or above this many pending proposals. ` +
                        `1 to ${RESEARCH_REVIEW_BACKLOG_LIMIT_MAX}. Run now is never blocked by this.`}
                  </FormHelperText>
                </FormControl>
              )}

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <FormControl size="sm" error={!!errors.maxResults} sx={{ flex: 1 }}>
                  <FormLabel>{draft.source === 'feed' ? 'Feed items per run' : 'Search results'}</FormLabel>
                  <Input
                    type="number"
                    value={draft.maxResults}
                    onChange={e => setField('maxResults')(e.target.value)}
                    slotProps={{
                      input: {
                        'data-testid': 'datalake-research-max-results-input',
                        min: 1,
                        max: RESEARCH_MAX_RESULTS_LIMIT,
                      },
                    }}
                  />
                  <FormHelperText>{errors.maxResults ?? `Up to ${RESEARCH_MAX_RESULTS_LIMIT}`}</FormHelperText>
                </FormControl>

                <FormControl size="sm" error={!!errors.maxProposals} sx={{ flex: 1 }}>
                  <FormLabel>Proposals per run</FormLabel>
                  <Input
                    type="number"
                    value={draft.maxProposals}
                    onChange={e => setField('maxProposals')(e.target.value)}
                    slotProps={{
                      input: {
                        'data-testid': 'datalake-research-max-proposals-input',
                        min: 1,
                        max: RESEARCH_MAX_PROPOSALS_LIMIT,
                      },
                    }}
                  />
                  <FormHelperText>{errors.maxProposals ?? `Up to ${RESEARCH_MAX_PROPOSALS_LIMIT}`}</FormHelperText>
                </FormControl>
              </Stack>

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <FormControl size="sm" error={!!errors.recencyDays} sx={{ flex: 1 }}>
                  <FormLabel>Only results from the last</FormLabel>
                  <Input
                    type="number"
                    placeholder="Any age"
                    value={draft.recencyDays}
                    onChange={e => setField('recencyDays')(e.target.value)}
                    endDecorator="days"
                    slotProps={{
                      input: {
                        'data-testid': 'datalake-research-recency-input',
                        min: 1,
                        max: RESEARCH_RECENCY_DAYS_LIMIT,
                      },
                    }}
                  />
                  <FormHelperText>{errors.recencyDays ?? 'Leave blank for no recency limit.'}</FormHelperText>
                </FormControl>

                <FormControl size="sm" error={!!errors.minRelevance} sx={{ flex: 1 }}>
                  <FormLabel>Minimum relevance</FormLabel>
                  <Input
                    type="number"
                    value={draft.minRelevance}
                    onChange={e => setField('minRelevance')(e.target.value)}
                    endDecorator="%"
                    slotProps={{
                      input: { 'data-testid': 'datalake-research-min-relevance-input', min: 0, max: 100, step: 1 },
                    }}
                  />
                  <FormHelperText>
                    {errors.minRelevance ?? '0 to 100. Below this, a result is never fetched or proposed.'}
                  </FormHelperText>
                </FormControl>
              </Stack>

              <FormControl size="sm" error={!!errors.costCeilingUsd}>
                <FormLabel>Cost ceiling</FormLabel>
                <Input
                  type="number"
                  value={draft.costCeilingUsd}
                  onChange={e => setField('costCeilingUsd')(e.target.value)}
                  startDecorator="$"
                  slotProps={{
                    input: {
                      'data-testid': 'datalake-research-cost-ceiling-input',
                      min: 0,
                      max: costCeilingLimitUsd,
                      step: 0.01,
                    },
                  }}
                />
                <FormHelperText>
                  {errors.costCeilingUsd ??
                    `Judgement spend for one run, paid from the lake owner's credits (their organization's pool if they belong to one). The run stops when it would exceed this. Indexing an approved page is not counted against this ceiling. Maximum $${microUsdToUsdInput(
                      RESEARCH_COST_CEILING_MICRO_USD_LIMIT
                    )}.`}
                </FormHelperText>
                {monthlyCostText && (
                  <FormHelperText data-testid="datalake-research-monthly-cost">{monthlyCostText}</FormHelperText>
                )}
              </FormControl>

              <FormControl size="sm" error={!!errors.itemRules}>
                <FormLabel>Item rules</FormLabel>
                <Stack spacing={1}>
                  {draft.itemRules.map((rule, index) => (
                    <Stack
                      key={index}
                      direction="row"
                      spacing={1}
                      sx={{ alignItems: 'flex-start', flexWrap: 'wrap', rowGap: 1 }}
                      data-testid={`datalake-research-rule-row-${index}`}
                    >
                      <Box sx={{ flex: 1, minWidth: '12rem' }}>
                        <Input
                          size="sm"
                          error={duplicateRows.has(index)}
                          placeholder="For example: the author works for a named company"
                          value={rule.condition}
                          onChange={e => setItemRule(index, { condition: e.target.value })}
                          slotProps={{ input: { 'data-testid': `datalake-research-rule-condition-${index}` } }}
                        />
                        {duplicateRows.has(index) && (
                          <FormHelperText data-testid={`datalake-research-rule-error-${index}`}>
                            {`Same as rule ${(duplicateRows.get(index) ?? 0) + 1}`}
                          </FormHelperText>
                        )}
                      </Box>
                      <Select
                        size="sm"
                        value={rule.action}
                        onChange={(_e, value) => value && setItemRule(index, { action: value })}
                        slotProps={{ button: { 'data-testid': `datalake-research-rule-action-${index}` } }}
                      >
                        {RESEARCH_ITEM_RULE_ACTIONS.map(action => (
                          <Option key={action} value={action}>
                            {ITEM_RULE_ACTION_LABEL[action]}
                          </Option>
                        ))}
                      </Select>
                      <Button
                        size="sm"
                        variant="plain"
                        color="neutral"
                        onClick={() => removeItemRule(index)}
                        data-testid={`datalake-research-rule-remove-${index}`}
                      >
                        Remove
                      </Button>
                    </Stack>
                  ))}
                  <Box>
                    <Button
                      size="sm"
                      variant="outlined"
                      color="neutral"
                      disabled={distinctRuleCount(draft.itemRules) >= RESEARCH_ITEM_RULES_MAX}
                      onClick={addItemRule}
                      data-testid="datalake-research-rule-add"
                    >
                      Add rule
                    </Button>
                  </Box>
                </Stack>
                {errors.itemRules ? (
                  <FormHelperText data-testid="datalake-research-rules-error">{errors.itemRules}</FormHelperText>
                ) : (
                  <FormHelperText>
                    Checked by a model against each item before it is proposed. A rule can only block or send to review.
                  </FormHelperText>
                )}
              </FormControl>

              <FormControl size="sm">
                <FormLabel>Tags to propose</FormLabel>
                <Input
                  placeholder="research, weekly"
                  value={draft.proposedTags}
                  onChange={e => setField('proposedTags')(e.target.value)}
                  slotProps={{ input: { 'data-testid': 'datalake-research-tags-input' } }}
                />
                <FormHelperText>
                  Shown on each proposal as suggestions only. Approving applies the lake tag, not these.
                </FormHelperText>
              </FormControl>
            </Stack>

            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <Button
                size="sm"
                color="primary"
                loading={saveBusy}
                disabled={!canSave}
                onClick={submit}
                data-testid="datalake-research-save-btn"
              >
                {editingId ? 'Save changes' : 'Save configuration'}
              </Button>
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                onClick={closeForm}
                data-testid="datalake-research-cancel-btn"
              >
                Cancel
              </Button>
              {!canSave && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-save-hint">
                  {missingRequired ? 'Add a name and what to look for to save.' : 'Fix the highlighted fields to save.'}
                </Typography>
              )}
            </Stack>
          </Stack>
        </Box>
      ) : (
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={openCreate}
          sx={{ alignSelf: 'flex-start' }}
          data-testid="datalake-research-new-btn"
        >
          New configuration
        </Button>
      )}

      {!!runs?.length && (
        <>
          <Divider />
          <Typography level="title-sm">Recent runs</Typography>
          {runs.map(run => (
            <Box key={run.id} data-testid="datalake-research-run-row">
              <Stack spacing={0.5}>
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                  <Chip size="sm" color={runStatusColor(run)} data-testid="datalake-research-run-status">
                    {runStatusWord(run)}
                  </Chip>
                  {run.trigger === 'periodic' && (
                    <Chip size="sm" variant="soft" color="neutral" data-testid="research-run-trigger-scheduled">
                      Scheduled
                    </Chip>
                  )}
                  <Typography level="body-xs" data-testid="datalake-research-run-config">
                    {runConfigLabel(run, configById)}
                  </Typography>
                  <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-run-when">
                    {[formatWhen(runStartedAt(run)), formatSpend(run.spentMicroUsd), judgeLabel(run, modelLabelById)]
                      .filter(Boolean)
                      .join(' \u00b7 ')}
                  </Typography>
                </Stack>
                {run.error && (
                  <Typography
                    level="body-xs"
                    color={run.status === 'failed' ? 'danger' : 'warning'}
                    data-testid="datalake-research-run-error"
                  >
                    {run.error}
                  </Typography>
                )}
                {/* A judge-failed run is `failed`, but its totals show how far the judge got. */}
                {(run.status === 'completed' || (run.status === 'failed' && run.totals.judgeFailed > 0)) && (
                  <Typography level="body-xs" data-testid="datalake-research-run-totals">
                    {runOutcomeSummary(run)}
                  </Typography>
                )}
                {(run.status === 'completed' || (run.status === 'failed' && run.totals.judgeFailed > 0)) &&
                  (() => {
                    const hint = runDropHint(run);
                    return hint ? (
                      <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-run-hint">
                        {hint}
                      </Typography>
                    ) : null;
                  })()}
                {run.stopReason && (
                  <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-research-run-stop-reason">
                    {stopReasonLabel(run, run.stopReason)}
                  </Typography>
                )}
                {configById.has(run.configId) && (
                  <Box>
                    <Button
                      size="sm"
                      variant="plain"
                      disabled={savingConfigId === run.configId || deletingConfigId === run.configId}
                      onClick={() => {
                        const lever = runFocusLever(run);
                        openEdit(configById.get(run.configId)!, {
                          forceAdvanced: !lever || !SITE_LIST_FOCUS_LEVERS.has(lever),
                          focusLever: lever,
                        });
                      }}
                      data-testid={`datalake-research-run-adjust-${run.id}`}
                    >
                      Adjust settings
                    </Button>
                  </Box>
                )}
              </Stack>
            </Box>
          ))}
        </>
      )}
    </Stack>
  );
}
