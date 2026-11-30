import {
  CREDITS_PER_USD_COST,
  FIXED_TEMPERATURE_MODELS,
  ModelInfo,
  isOpenAIModelName,
  offPeakMultiplierAt,
  pricingTierForTokens,
  type OffPeakPricing,
} from '@bike4mind/common';
import dayjs from 'dayjs';

export const isOpenAIModel = isOpenAIModelName;

// Metadata Chip Types
export type ChipVariant = 'default' | 'blue' | 'green' | 'yellow' | 'red' | 'purple' | 'blue-filled';

// Memoized date calculation
const getThreeMonthsAgo = (() => {
  let cachedDate: dayjs.Dayjs | null = null;
  let cacheTime = 0;
  const CACHE_DURATION = 1000 * 60 * 60; // 1 hour cache

  return () => {
    const now = Date.now();
    if (!cachedDate || now - cacheTime > CACHE_DURATION) {
      cachedDate = dayjs().subtract(3, 'months');
      cacheTime = now;
    }
    return cachedDate;
  };
})();

// Check if a single model is newly released (within last 3 months)
export const isNewModel = (model: ModelInfo): boolean => {
  return Boolean(model.releaseDate && dayjs(model.releaseDate).isAfter(getThreeMonthsAgo()));
};

// Determine pricing tier for a model at the rates in effect at `at`, off-peak discount included
export const getModelPriceTier = (model: ModelInfo, at: Date = new Date()): { tier: string; variant: ChipVariant } => {
  if (!model.pricing || Object.keys(model.pricing).length === 0) {
    return { tier: 'Low', variant: 'green' }; // Default to lowest tier if no pricing info
  }

  // Get the first pricing tier
  const firstKey = Number(Object.keys(model.pricing)[0]);
  if (isNaN(firstKey) || !model.pricing[firstKey]) {
    return { tier: 'Low', variant: 'green' };
  }

  // Calculate average cost (input + output)
  const avgCost =
    ((model.pricing[firstKey].input + model.pricing[firstKey].output) / 2) * offPeakMultiplierAt(model.offPeak, at);

  // For text models, use different thresholds than image models
  if (model.type === 'text') {
    if (avgCost >= 5 / 1000000) {
      // Models like GPT-4, Claude 3 Opus, etc.
      return { tier: 'High', variant: 'red' };
    } else if (avgCost >= 0.5 / 1000000) {
      // Models like GPT-4o, Claude 3 Sonnet, etc.
      return { tier: 'Medium', variant: 'yellow' };
    }
    return { tier: 'Low', variant: 'green' }; // Models like GPT-3.5, Claude Instant, etc.
  } else {
    // Image models
    if (avgCost >= 0.05) {
      // Very expensive image models
      return { tier: 'High', variant: 'red' };
    } else if (avgCost >= 0.02) {
      // Medium priced image models
      return { tier: 'Medium', variant: 'yellow' };
    }
    return { tier: 'Low', variant: 'green' }; // Lower priced image models
  }
};

export const getChipStyles = (variant: ChipVariant, isMaximum: boolean, mode: string | undefined, label: string) => {
  const baseStyles = {
    fontSize: '13px',
    fontWeight: isMaximum ? 'bold' : '400',
    padding: '0px 12px',
    height: '1.5rem',
    backgroundColor: mode === 'dark' ? 'rgba(19, 24, 28, 1)' : '#FFFFFF',
  };

  const variantStyles = {
    default: {
      border: mode === 'dark' ? '1px solid rgba(209, 228, 244, 0.2)' : '1px solid #D1E4F4',
    },
    blue: {
      border: '1px solid #0B6BCB',
      background:
        mode === 'dark'
          ? 'linear-gradient(rgba(11, 106, 203, 0.02), rgba(11, 107, 203, 0.04)), rgba(19, 24, 28, 1)'
          : 'linear-gradient(rgba(11, 106, 203, 0.02), rgba(11, 107, 203, 0.04)), #FFFFFF',
    },
    green: {
      border: label === 'Low' || label === 'Fast' ? '1px solid rgba(209, 228, 244, 0.2)' : '1px solid #1FB84B',
      color: label === 'Low' || label === 'Fast' ? 'text.primary' : undefined,
      background:
        mode === 'dark'
          ? 'linear-gradient(rgba(31, 184, 75, 0.05), rgba(31, 184, 75, 0.2)), rgba(19, 24, 28, 1)'
          : 'linear-gradient(rgba(31, 184, 75, 0.05), rgba(31, 184, 75, 0.1)), #FFFFFF',
      animation: isMaximum ? 'pulse 2s infinite' : 'none',
      '@keyframes pulse': {
        '0%': { boxShadow: '0 0 0 0 rgba(76, 175, 80, 0.4)' },
        '70%': { boxShadow: '0 0 0 5px rgba(76, 175, 80, 0)' },
        '100%': { boxShadow: '0 0 0 0 rgba(76, 175, 80, 0)' },
      },
    },
    yellow: {
      color: '#F59E0B',
      border: mode === 'dark' ? '1px solid rgba(209, 228, 244, 0.2)' : '1px solid #D1E4F4',
      backgroundColor: 'transparent',
    },
    red: {
      color: '#EF4444',
      border: mode === 'dark' ? '1px solid rgba(209, 228, 244, 0.2)' : '1px solid #D1E4F4',
      backgroundColor: 'transparent',
    },
    purple: {
      color: '#FFFFFF',
      backgroundColor: '#A52ECD',
    },
    'blue-filled': {
      color: '#FFFFFF',
      backgroundColor: '#0B6BCB',
    },
  };

  return { ...baseStyles, ...variantStyles[variant] };
};

// Stats-based helper (used by non-admin components with pre-aggregated data from /api/models/stats).
// Keyed by model id like the stats payload and the callers' comparisons - never by display name.
// Empty stats yield null, not a seed: speed is a claim about observed usage, and a hardcoded seed
// would go stale silently while still looking authoritative.
export const getModelSpeedFromStats = (
  modelId: string,
  avgResponseTime: Record<string, number>
): 'fast' | 'medium' | 'slow' | null => {
  const avg = avgResponseTime?.[modelId];
  if (avg == null) return null;

  if (avg < 7000) return 'fast';
  if (avg < 15000) return 'medium';
  return 'slow';
};

export const getModelSpeedVariant = (speed: 'fast' | 'medium' | 'slow'): ChipVariant => {
  switch (speed) {
    case 'fast':
      return 'green';
    case 'medium':
      return 'yellow';
    case 'slow':
      return 'red';
    default:
      return 'default';
  }
};

export const getModelSpeedTooltip = (speed: 'fast' | 'medium' | 'slow'): string => {
  switch (speed) {
    case 'fast':
      return 'Fast response time (< 7s average)';
    case 'medium':
      return 'Medium response time (7-15s average)';
    case 'slow':
      return 'Slower response time (> 15s average)';
    default:
      return 'Response time unknown';
  }
};

const creditFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

/**
 * Credits per 1M input and output tokens at the model's base pricing tier, in effect at `at`, or
 * null when the model is not a text model or has no price (a `freeToRun` model reports zeros).
 * Priced at CREDITS_PER_USD_COST, the rate settlement charges in expectation
 * (usdToCreditsStochastic), not usdToCredits, whose round-up is for holds. Must stay in sync with
 * getTextModelCreditsPer1M (b4m-core/common/src/pricing.ts), which prices the Profile > Usage table
 * and GET /api/v1/models: same tier, same null/zero rules, same 4-decimal pre-round. That table
 * lists the peak rates, so off-peak this reads lower by the model's offPeak multiplier.
 * Prompt-cache discounts can make real turns cheaper.
 */
export const getModelCreditRates = (
  model: ModelInfo,
  at: Date = new Date()
): { input: string; output: string } | null => {
  if (model.type !== 'text' || !model.pricing) return null;
  const tier = pricingTierForTokens(model, 0);
  const rates = tier === null ? undefined : model.pricing[tier];
  if (!rates || !Number.isFinite(rates.input) || !Number.isFinite(rates.output)) return null;
  if (!model.freeToRun && rates.input === 0 && rates.output === 0) return null;
  const scale = offPeakMultiplierAt(model.offPeak, at);
  const per1M = (usdPerToken: number) =>
    creditFormat.format(Math.round(usdPerToken * scale * 1_000_000 * CREDITS_PER_USD_COST * 10_000) / 10_000);
  return { input: per1M(rates.input), output: per1M(rates.output) };
};

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const formatWeekdays = (days: readonly number[]): string => {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  const run = sorted.length > 2 && sorted.every((day, i) => i === 0 || day === sorted[i - 1] + 1);
  return run
    ? `${WEEKDAY_NAMES[sorted[0]]}-${WEEKDAY_NAMES[sorted[sorted.length - 1]]}`
    : sorted.map(day => WEEKDAY_NAMES[day]).join(', ');
};

/** "Mon-Fri 01:00-04:00 and 06:00-10:00 UTC": the peak windows, grouped by the weekdays they run on. */
const formatPeakHours = (schedule: OffPeakPricing): string => {
  const groups = new Map<string, string[]>();
  for (const window of schedule.peakWindows) {
    const days = window.days?.length ? formatWeekdays(window.days) : '';
    groups.set(days, [...(groups.get(days) ?? []), `${window.start}-${window.end}`]);
  }
  const parts = [...groups].map(([days, times]) => [days, times.join(' and ')].filter(Boolean).join(' '));
  return `${parts.join('; ')} UTC`;
};

/** Which side of a model's time-of-day schedule `at` falls on, for the cost tooltip; null without a usable schedule. */
const describeOffPeak = (model: ModelInfo, at: Date = new Date()): string | null => {
  const schedule = model.offPeak;
  if (!schedule || !(schedule.multiplier > 0 && schedule.multiplier < 1) || schedule.peakWindows.length === 0) {
    return null;
  }
  const discount = `${Math.round((1 - schedule.multiplier) * 100)}% off`;
  const peakHours = formatPeakHours(schedule);
  return offPeakMultiplierAt(schedule, at) < 1
    ? `Off-peak rate, ${discount}; peak hours are ${peakHours}`
    : `Peak rate; ${discount} outside ${peakHours}`;
};

// Model price tier tooltip text, with the credit figure in effect at `at` when the model has a price
export const getPriceTierTooltip = (priceTier: string, model?: ModelInfo, at: Date = new Date()): string => {
  const tierText = (() => {
    switch (priceTier) {
      case 'Low':
        return 'Lower cost model';
      case 'Medium':
        return 'Medium cost model';
      case 'High':
        return 'Premium cost model';
      default:
        return 'Cost information unavailable';
    }
  })();
  const rates = model ? getModelCreditRates(model, at) : null;
  if (!rates) return tierText;
  const priced = `${tierText}: ${rates.input} credits per 1M input tokens, ${rates.output} per 1M output`;
  const schedule = model ? describeOffPeak(model, at) : null;
  return schedule ? `${priced}. ${schedule}` : priced;
};

// Space thousands separators: the Max output tokens read-out and the notices about that setting
// share it, so one screen never shows "8 192" beside "8,192".
export const formatTokenBudget = (tokens: number): string => tokens.toLocaleString().replace(/,/g, ' ');

// Smallest default we ever hand a large-context model, so the headroom share below can only
// raise the old flat cap, never lower it.
const LARGE_CONTEXT_FLOOR = 16384;
// Above this window size, headroom is a share of the context rather than a flat cap.
const SMALL_CONTEXT_WINDOW = 32768;

// Default for max_tokens. The server reserves this whole value out of the context window when
// it computes maxSafeInputTokens (ChatCompletionProcess), so the default has to leave room for
// input - but as a *share* of the window, not a flat number. A flat 16384 cap meant a 1M-token
// model with a 128000-token ceiling could only emit 12.8% of what it advertises, which is what
// truncated large artifacts. Small windows halve; large ones take a quarter of the window
// (never below LARGE_CONTEXT_FLOOR), bounded by the model's own advertised ceiling - unless
// that ceiling was only derived (see maxOutputTokensDerived), in which case the window share
// stands on its own.
export const computeDefaultMaxTokens = (
  modelInfo: Pick<ModelInfo, 'contextWindow' | 'max_tokens' | 'maxOutputTokensDerived'>
): number => {
  const contextWindow = modelInfo.contextWindow ?? 0;
  const modelMaxTokens = modelInfo.max_tokens ?? 0;
  if (contextWindow <= 0 || modelMaxTokens <= 0) return Math.floor(modelMaxTokens);
  const windowShare =
    contextWindow <= SMALL_CONTEXT_WINDOW ? contextWindow / 2 : Math.max(LARGE_CONTEXT_FLOOR, contextWindow / 4);
  // A derived max_tokens is toModelInfo's stand-in for a row that declares none (see models.ts),
  // so it must not clamp this window-based target back down to it - that would re-pin the same
  // default the derivation exists to be distinguished from.
  if (modelInfo.maxOutputTokensDerived === true) return Math.floor(windowShare);
  return Math.floor(Math.min(modelMaxTokens, windowShare));
};

// Re-fit a persisted max_tokens onto a model. An unset value, or one carried over from a bigger
// model, is always replaced with this model's default - the former has no meaning and the latter
// would starve the new model's input budget.
//
// Raising a below-default value is opt-in via `allowRaise`, because the two cases differ: on an
// actual model SWITCH a low carry-over is stale (it would cap a frontier model far below what it
// can emit - the client value is the binding ceiling, the server only clamps down), but for the
// model the user is already on it is their own deliberate setting, and raising it there would
// discard that choice on every page reload and catalog refetch.
// Keep in sync with the model-change effect in contexts/LLMContext.tsx.
export const refitMaxTokensForModel = (
  currentMaxTokens: number,
  modelInfo: Pick<ModelInfo, 'contextWindow' | 'max_tokens' | 'maxOutputTokensDerived'>,
  { allowRaise = true }: { allowRaise?: boolean } = {}
): number => {
  const isDerived = modelInfo.maxOutputTokensDerived === true;
  const ceiling = modelInfo.max_tokens ?? 0;
  if (!isDerived && ceiling <= 0) return currentMaxTokens;
  const target = computeDefaultMaxTokens(modelInfo);
  // A derived ceiling states nothing about the model (see computeDefaultMaxTokens), so it must
  // not be treated as a real cap that resets a value already set above it.
  if (currentMaxTokens <= 0 || (!isDerived && currentMaxTokens > ceiling)) return target;
  if (allowRaise && currentMaxTokens < target) return target;
  return currentMaxTokens;
};

/**
 * The LLM-store patch that must accompany every model change. Kept here rather than
 * inlined at each switch site (the picker in AdvancedAIModal, the stale-pin prompt in
 * StaleModelPrompt) so the two cannot drift on what "changing model" entails.
 *
 * Callers persist the pin separately via updateSessionToServer, since only they know
 * the session and whether the write should be wrapped in a transition.
 */
export const buildModelSelectionPatch = (modelInfo: ModelInfo) => ({
  sessionModelOverride: null,
  hasExplicitSessionModelSelection: true,
  model: modelInfo.id,
  max_tokens: computeDefaultMaxTokens(modelInfo),
  ...(FIXED_TEMPERATURE_MODELS.has(modelInfo.id) && { temperature: 1.0 }),
  // Per-kind memory, so switching between a text and an image model returns you to the last one
  // you used of that kind rather than a default. Keyed on the catalog's type instead of the
  // IMAGE_MODELS name list; video and speech-to-text land on the text slot, as before.
  ...(modelInfo.type === 'image' ? { lastUsedImageModel: modelInfo.id } : { lastUsedTextModel: modelInfo.id }),
});
