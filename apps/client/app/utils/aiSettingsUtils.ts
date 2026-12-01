import {
  FIXED_TEMPERATURE_MODELS,
  ModelInfo,
  getTextModelCreditsPer1M,
  isOpenAIModelName,
  offPeakMultiplierAt,
  parsePricingWindow,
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
 * Formats getTextModelCreditsPer1M (b4m-core/common/src/pricing.ts), so the tooltip and the
 * Profile > Usage table read the same. Prompt-cache discounts can make real turns cheaper.
 */
export const getModelCreditRates = (
  model: ModelInfo,
  at: Date = new Date()
): { input: string; output: string } | null => {
  const rates = getTextModelCreditsPer1M(model, at);
  return rates ? { input: creditFormat.format(rates.input), output: creditFormat.format(rates.output) } : null;
};

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MINUTE_MS = 60_000;

// Three or more consecutive weekdays, wrapping past Saturday, read as a range: "Sun-Thu", "Sat-Mon".
const formatWeekdays = (days: readonly number[]): string => {
  const set = new Set(days);
  const sorted = [...set].sort((a, b) => a - b);
  const first = sorted.find(day => !set.has((day + 6) % 7)) ?? 0;
  const run = set.size > 2 && sorted.every((_, i) => set.has((first + i) % 7));
  return run
    ? `${WEEKDAY_NAMES[first]}-${WEEKDAY_NAMES[(first + set.size - 1) % 7]}`
    : sorted.map(day => WEEKDAY_NAMES[day]).join(', ');
};

type ParsedWindow = NonNullable<ReturnType<typeof parsePricingWindow>>;
/** Peak hours on one clock: the weekdays they open on (empty for every day), their range, and its zone. */
type PeakSpan = { days: string; range: string; zone: string };

// "Mon-Fri 01:00-04:00 and 06:00-10:00 UTC": ranges grouped by weekdays, a zone they share named once.
const joinSpans = (spans: readonly PeakSpan[]): string => {
  const groups = new Map<string, PeakSpan[]>();
  for (const span of spans) groups.set(span.days, [...(groups.get(span.days) ?? []), span]);
  return [...groups]
    .map(([days, group]) => {
      const shared = group.every(span => span.zone === group[0].zone);
      const ranges = group.map(span => (shared ? span.range : `${span.range} ${span.zone}`)).join(' and ');
      return [days, ranges, shared ? group[0].zone : ''].filter(Boolean).join(' ');
    })
    .join('; ');
};

const hhmm = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const daysLabel = (window: ParsedWindow, days: readonly number[]) =>
  new Set(window.days).size < 7 ? formatWeekdays(days) : '';

/**
 * Every opening of every window in the seven days from the next peak opening after `at` (or the one
 * `at` falls in), so a local clock reads each at the offset it will actually open under.
 */
const peakOpenings = (windows: readonly ParsedWindow[], at: Date) => {
  const now = at.getTime();
  const weekStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - at.getUTCDay());
  const firstWhere = (ms: number, ok: (start: number) => boolean) => {
    let start = ms;
    while (!ok(start)) start += WEEK_MS;
    return start;
  };
  const slots = windows.flatMap((window, index) =>
    window.days.map(day => ({
      index,
      base: weekStart - WEEK_MS + day * DAY_MS + window.start * MINUTE_MS,
      lengthMs: (window.end - window.start + (window.end > window.start ? 0 : 1440)) * MINUTE_MS,
    }))
  );
  const anchor = Math.min(...slots.map(slot => firstWhere(slot.base, start => start + slot.lengthMs > now)));
  return slots.map(slot => {
    const startMs = firstWhere(slot.base, start => start >= anchor);
    return { index: slot.index, startMs, endMs: startMs + slot.lengthMs };
  });
};

// Weekday names come from an en-US formatter whatever the viewer's locale, so WEEKDAY_NAMES can read them.
const clockSpans = (
  windows: readonly ParsedWindow[],
  openings: ReturnType<typeof peakOpenings>,
  timeZone: string,
  hour12: boolean
): PeakSpan[] => {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: hour12 ? 'h12' : 'h23',
    timeZoneName: 'short',
  });
  const read = (ms: number) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
    return {
      day: WEEKDAY_NAMES.indexOf(parts.weekday ?? ''),
      time: `${parts.hour}:${parts.minute}`,
      period: parts.dayPeriod ?? '',
      zone: parts.timeZoneName ?? timeZone,
    };
  };
  return windows.flatMap((window, index) => {
    const byRange = new Map<string, { range: string; zone: string; days: number[] }>();
    for (const opening of openings.filter(candidate => candidate.index === index)) {
      const from = read(opening.startMs);
      const to = read(opening.endMs);
      const shift = from.zone !== to.zone;
      const start = [from.time, shift || from.period !== to.period ? from.period : '', shift ? from.zone : ''];
      const range = `${start.filter(Boolean).join(' ')}-${[to.time, to.period].filter(Boolean).join(' ')}`;
      const entry = byRange.get(`${range} ${to.zone}`) ?? { range, zone: to.zone, days: [] };
      byRange.set(`${range} ${to.zone}`, { ...entry, days: [...entry.days, from.day] });
    }
    return [...byRange.values()].map(({ range, zone, days }) => ({ days: daysLabel(window, days), range, zone }));
  });
};

/** The peak hours on the viewer's clock, or null when they read the same as UTC or the zone is unknown. */
const localPeakHours = (windows: readonly ParsedWindow[], at: Date, clock: ViewerClock): string | null => {
  if (!Number.isFinite(at.getTime())) return null;
  const openings = peakOpenings(windows, at);
  try {
    const local = clockSpans(windows, openings, clock.timeZone, clock.hour12);
    const unzoned = (spans: PeakSpan[]) => joinSpans(spans.map(span => ({ ...span, zone: '' })));
    return unzoned(local) === unzoned(clockSpans(windows, openings, 'UTC', clock.hour12)) ? null : joinSpans(local);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
};

/** Which side of a model's time-of-day schedule `at` falls on, for the cost tooltip; null without a usable schedule. */
const describeOffPeak = (model: ModelInfo, at: Date, clock: ViewerClock): string | null => {
  const schedule = model.offPeak;
  if (!schedule || !(schedule.multiplier > 0 && schedule.multiplier < 1) || !Array.isArray(schedule.peakWindows)) {
    return null;
  }
  const windows = schedule.peakWindows.map(parsePricingWindow);
  if (windows.length === 0 || !windows.every((window): window is ParsedWindow => window !== null)) return null;
  const discount = `${Math.round((1 - schedule.multiplier) * 100)}% off`;
  const utc = joinSpans(
    windows.map(window => ({
      days: daysLabel(window, window.days),
      range: `${hhmm(window.start)}-${hhmm(window.end)}`,
      zone: 'UTC',
    }))
  );
  const local = localPeakHours(windows, at, clock);
  const peakHours = local ? `${local} (${utc})` : utc;
  return offPeakMultiplierAt(schedule, at) < 1
    ? `Off-peak rate, ${discount}; peak hours are ${peakHours}`
    : `Peak rate; ${discount} outside ${peakHours}`;
};

/** The clock the tooltip names peak hours on. */
export type ViewerClock = { timeZone: string; hour12: boolean };

const viewerClock = (): ViewerClock => {
  const { timeZone, hourCycle } = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions();
  return { timeZone, hour12: hourCycle === 'h11' || hourCycle === 'h12' };
};

/**
 * Model price tier tooltip text, with the credit figure in effect at `at` when the model has a price.
 * A model priced by time of day also names its peak hours on the viewer's clock and in UTC.
 */
export const getPriceTierTooltip = (
  priceTier: string,
  model?: ModelInfo,
  at: Date = new Date(),
  clock: ViewerClock = viewerClock()
): string => {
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
  const schedule = model ? describeOffPeak(model, at, clock) : null;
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
