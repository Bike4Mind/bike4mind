import { z } from 'zod';
import { pricingTierForTokens } from './models';

/**
 * The cheap-model lane: the text models an admin lists in Free-Tier Allowed Models
 * (freeTierAllowedModels), less any priced above the cheap-lane output ceiling. While Cheap Lane is on
 * (cheapLaneEnabled with a positive daily credit ceiling), eligible turns are exempt from the
 * ordinary free-tier daily cap (packages/server-utils/src/billing/freeTierDailyCapGate.ts) and the
 * new-account spend cap (b4m-core/services/src/creditService/newAccountSpendCap.ts). The lane has its
 * own UTC-day credit ceiling for free accounts, plus prompt and request-rate limits
 * (packages/server-utils/src/billing/cheapLane.ts).
 * Membership is read from the admin list and the model catalog at request time.
 */

/** Every setting the lane reads; pass to getSettingsMap({ names }) when reading a subset. */
export const CHEAP_LANE_SETTING_NAMES = [
  'cheapLaneEnabled',
  'cheapLaneWebOnly',
  'cheapLaneMaxOutputUsdPer1M',
  'cheapLaneMaxPromptTokens',
  'cheapLaneDailySpendCapCredits',
  'cheapLaneRequestsPerMinute',
  'cheapLaneOutOfCreditsDailyBudgetUsd',
  'freeTierAllowedModels',
] as const;

export type CheapLaneSettingName = (typeof CHEAP_LANE_SETTING_NAMES)[number];

export type CheapLaneSettings = {
  /** The switch is on and a positive daily credit ceiling is configured. */
  enabled: boolean;
  /** Only turns from a signed-in web session take the lane; API keys and the CLI keep the normal caps. */
  webOnly: boolean;
  /** Free-Tier Allowed Models, as the admin listed them. */
  listedModels: readonly string[];
  /** Output price ceiling in USD per 1M tokens; 0 turns the guardrail off. */
  maxOutputUsdPer1M: number;
  /** Prompt-token ceiling for a capped account's lane turn; 0 turns it off. */
  maxPromptTokens: number;
  /** Lane credits per free account per UTC day; 0 keeps the lane inactive. */
  dailySpendCapCredits: number;
  /** Lane turns per user per minute; 0 turns the limit off. */
  requestsPerMinute: number;
  /** USD the platform pays per UTC day for lane turns of accounts that are out of credits; 0 stops those turns. */
  outOfCreditsDailyBudgetUsd: number;
};

const finiteOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

const positiveDailySpendCapSchema = z.number().int().positive();

/** Reads the lane's settings through `get`, e.g. `key => getSettingsValue(key, settings)`. */
export function readCheapLaneSettings(get: (key: CheapLaneSettingName) => unknown): CheapLaneSettings {
  const listed = get('freeTierAllowedModels');
  const dailySpendCap = positiveDailySpendCapSchema.safeParse(get('cheapLaneDailySpendCapCredits'));
  return {
    enabled: get('cheapLaneEnabled') === true && dailySpendCap.success,
    webOnly: get('cheapLaneWebOnly') !== false,
    listedModels: Array.isArray(listed) ? listed.filter((id): id is string => typeof id === 'string') : [],
    maxOutputUsdPer1M: finiteOr(get('cheapLaneMaxOutputUsdPer1M'), 0),
    maxPromptTokens: finiteOr(get('cheapLaneMaxPromptTokens'), 0),
    dailySpendCapCredits: dailySpendCap.success ? dailySpendCap.data : 0,
    requestsPerMinute: finiteOr(get('cheapLaneRequestsPerMinute'), 0),
    outOfCreditsDailyBudgetUsd: finiteOr(get('cheapLaneOutOfCreditsDailyBudgetUsd'), 0),
  };
}

/** The catalog fields lane membership reads: a ModelInfo, or an admin model row's equivalents. */
export type CheapLaneCatalogEntry = {
  id: string;
  type: string;
  /** USD per token by prompt-token tier (upper bounds), as ModelInfo.pricing; absent or empty when unpriced. */
  pricing?: Record<number, { input: number; output: number }> | null;
  freeToRun?: boolean;
};

export type CheapLaneExclusion = 'not_in_catalog' | 'not_text' | 'over_price_ceiling' | 'unpriced';

export type CheapLaneModelStatus =
  | { id: string; inLane: true; outputUsdPer1M: number | null }
  | { id: string; inLane: false; reason: CheapLaneExclusion; outputUsdPer1M: number | null };

const USD_PER_TOKEN_TO_PER_1M = 1_000_000;

/**
 * The highest output price, in USD per 1M tokens, a prompt of up to `maxPromptTokens` can be billed at: every
 * tier up to the one that covers the cap, so a price step below the cap counts. With no cap (0), every tier.
 * Null when the model has no usable price.
 */
export function maxOutputUsdPer1MWithin(entry: CheapLaneCatalogEntry, maxPromptTokens: number): number | null {
  const pricing = entry.pricing;
  if (!pricing || Object.keys(pricing).length === 0) return entry.freeToRun ? 0 : null;
  const coveringTier = maxPromptTokens > 0 ? pricingTierForTokens({ pricing }, maxPromptTokens) : Infinity;
  if (coveringTier === null) return null;
  let highest: number | null = null;
  for (const [threshold, tier] of Object.entries(pricing)) {
    if (Number(threshold) > coveringTier) continue;
    if (!Number.isFinite(tier.output)) return null;
    highest = Math.max(highest ?? 0, tier.output * USD_PER_TOKEN_TO_PER_1M);
  }
  if (highest === 0 && !entry.freeToRun) {
    // A listed $0 text model that is not marked free has no real price (it cannot run under credits anyway).
    return null;
  }
  return highest;
}

/**
 * Where each listed model stands, in list order without repeats. Only explicitly listed ids count: the gate's
 * "media" scope opens every text model to free accounts but does not widen the lane.
 */
export function cheapLaneModelStatuses(
  settings: Pick<CheapLaneSettings, 'listedModels' | 'maxOutputUsdPer1M' | 'maxPromptTokens'>,
  catalog: readonly CheapLaneCatalogEntry[]
): CheapLaneModelStatus[] {
  const byId = new Map(catalog.map(entry => [entry.id, entry]));
  const statuses: CheapLaneModelStatus[] = [];
  for (const id of new Set(settings.listedModels)) {
    const entry = byId.get(id);
    if (!entry) {
      statuses.push({ id, inLane: false, reason: 'not_in_catalog', outputUsdPer1M: null });
      continue;
    }
    if (entry.type !== 'text') {
      statuses.push({ id, inLane: false, reason: 'not_text', outputUsdPer1M: null });
      continue;
    }
    const outputUsdPer1M = maxOutputUsdPer1MWithin(entry, settings.maxPromptTokens);
    if (settings.maxOutputUsdPer1M > 0) {
      if (outputUsdPer1M === null) {
        statuses.push({ id, inLane: false, reason: 'unpriced', outputUsdPer1M });
        continue;
      }
      if (outputUsdPer1M > settings.maxOutputUsdPer1M) {
        statuses.push({ id, inLane: false, reason: 'over_price_ceiling', outputUsdPer1M });
        continue;
      }
    }
    statuses.push({ id, inLane: true, outputUsdPer1M });
  }
  return statuses;
}

/** The ids of the models in the lane. */
export function cheapLaneModelIds(statuses: readonly CheapLaneModelStatus[]): string[] {
  return statuses.filter(status => status.inLane).map(status => status.id);
}

/** The request a cap is asked about: the model it bills and whether a signed-in web session made it. */
export type CheapLaneRequest = {
  model: string | null | undefined;
  /** False for a personal API key, the CLI, and internal or queued work started without a web session. */
  webSession: boolean;
};

/** Server-owned admission carried with a queued turn. A null rate means the door kept ordinary caps. */
export const QueuedCheapLaneAdmissionSchema = z.object({
  model: z.string().min(1),
  requestsPerMinute: z.number().int().nonnegative().nullable(),
});
export type QueuedCheapLaneAdmission = z.infer<typeof QueuedCheapLaneAdmissionSchema>;

/** A request resolved against the lane, as the caps receive it. */
export type CheapLaneTurn = CheapLaneRequest & { laneModels: readonly string[] };

/** The door's billing and prompt admission for a single completion. */
export type CheapLaneExecutionOptions = {
  turn: CheapLaneTurn | undefined;
  capped: boolean;
  maxPromptTokens?: number;
  onPromptRefused?: () => void;
  /**
   * Checks a paid tool charge in a capped lane turn against the free-tier daily cap as ordinary spend (lane spend
   * left out); throws insufficient_credits on a refusal. Tool charges are recorded as ordinary spend, not lane spend.
   */
  checkToolSpend?: (credits: number) => Promise<void>;
};

/**
 * - `off`: the lane is inactive or the request names no model; every cap behaves as before the lane existed.
 * - `lane`: exempt from the credit-velocity caps.
 * - `frontier`: a model outside the lane; cheap-lane spend is left out of the totals its caps count.
 * - `notWeb`: a request without a web session while Web Only is on; the normal caps count all spend.
 */
export type CheapLaneDecision = 'off' | 'lane' | 'frontier' | 'notWeb';

export function decideCheapLane(
  settings: Pick<CheapLaneSettings, 'enabled' | 'webOnly'>,
  turn: CheapLaneTurn | undefined
): CheapLaneDecision {
  if (!settings.enabled || !turn?.model) return 'off';
  if (settings.webOnly && !turn.webSession) return 'notWeb';
  if (!turn.laneModels.includes(turn.model)) return 'frontier';
  return 'lane';
}

/**
 * Whether a cap leaves out recorded lane spend: a frontier turn while the lane has models, and any request that names
 * no model (a hold path, a tool charge) while the lane is active. Lane spend has its own ceiling. A request without a
 * web session while Web Only is on still counts everything.
 */
export function shouldExcludeCheapLaneSpend(
  decision: CheapLaneDecision,
  turn: CheapLaneTurn | undefined,
  settings?: Pick<CheapLaneSettings, 'enabled'>
): boolean {
  if (decision === 'frontier') return (turn?.laneModels.length ?? 0) > 0;
  return decision === 'off' && settings?.enabled === true && !turn?.model;
}

/** CloudWatch namespace and metric for lane events; dashboards key on these and on the dimension names. */
export const CHEAP_LANE_METRIC_NAMESPACE = 'Lumina5/Billing';
export const CHEAP_LANE_METRIC_NAME = 'CheapLaneEvent';
export type CheapLaneMetricEvent = 'taken' | 'refused' | 'clamped';
export type CheapLaneMetricLimit = 'none' | 'dailyCredits' | 'requestsPerMinute' | 'promptTokens';
