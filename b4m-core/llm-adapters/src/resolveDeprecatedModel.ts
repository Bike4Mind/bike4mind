import { Logger } from '@bike4mind/observability';
import { isDedicatedApiModel, isModelDeprecated, type ModelInfo, type SupersededModelInfo } from '@bike4mind/common';
import { recordDeprecatedModelRequest } from './modelSunsetMetrics';
/**
 * Runtime safety net for deprecated model IDs.
 *
 * When a model ID stored in the database or passed from a user session
 * references a deprecated/retired model, this resolver maps it to the
 * closest modern equivalent.
 *
 * Entry criterion is "superseded within its backend family", NOT "404s
 * upstream". A model that hard-fails is a loud, self-reporting bug someone
 * fixes within the hour; a model that still resolves but is generations stale
 * is a SILENT one, because a user cannot tell an obsolete model from a bad
 * product and so never reports it. The second failure mode is the more
 * damaging one, so both belong here.
 *
 * Invariant: every catalog entry carrying a `deprecationDate` must have a
 * mapping here, enforced by a test in resolveDeprecatedModel.test.ts. A model
 * hidden from the picker is still reachable through a session's pinned
 * `lastUsedModel`, so hiding it without mapping it strands existing sessions.
 * A mapping for a model still served waits for its date (REDIRECT_NOT_BEFORE).
 *
 * Mappings must not silently raise a user's cost. Where the modern equivalent
 * is more expensive than what the user chose, prefer the cheapest CURRENT
 * model that preserves the original's intent (see gemini-2.5-flash below).
 *
 * Two tables feed the resolver: the catalog overlay below (lifecycle.replacedBy
 * on rows the catalog marks deprecated or retired, refreshed by
 * getAvailableModels) and this static map, the cold-start seed the catalog
 * overlay gradually makes redundant.
 *
 * The warn produces a CloudWatch-searchable `[model-sunset]` signal.
 */

/**
 * Exported for the stale-reference report, which audits these targets, and so
 * tests can enforce the deprecationDate <-> mapping invariant described above.
 */
export const DEPRECATED_MODEL_MAP: Record<string, string> = {
  // Bedrock models
  'anthropic.claude-3-5-sonnet-20240620-v1:0': 'global.anthropic.claude-sonnet-5-5',
  'anthropic.claude-3-opus-20240229-v1:0': 'global.anthropic.claude-opus-5-5',
  'us.anthropic.claude-3-5-sonnet-20241022-v2:0': 'global.anthropic.claude-sonnet-5-5',
  'us.anthropic.claude-3-7-sonnet-20250219-v1:0': 'global.anthropic.claude-sonnet-5-5',
  // Haiku 5.5, not 4.5: 3 Haiku is $0.25/$1.25 per 1M and 4.5 is $1/$5, a 4x raise. Haiku 5.5 is
  // $0.10/$0.50 up to 100K prompt tokens and $0.50/$2.50 beyond, so only a prompt over 100K costs more.
  'anthropic.claude-3-haiku-20240307-v1:0': 'global.anthropic.claude-haiku-5-5',
  // Haiku 5.5, not 4.5: 3.5 Haiku is $0.80/$4.00 per 1M and 4.5 is $1/$5, a raise. Haiku 5.5 is
  // $0.10/$0.50 up to 100K prompt tokens and $0.50/$2.50 beyond, cheaper in every tier.
  'us.anthropic.claude-3-5-haiku-20241022-v1:0': 'global.anthropic.claude-haiku-5-5',
  // Superseded within the Bedrock Claude family by the current Sonnet 5.5 / Opus 5.5;
  // successors are no more expensive.
  'us.anthropic.claude-opus-4-20250514-v1:0': 'global.anthropic.claude-opus-5-5',
  'us.anthropic.claude-opus-4-1-20250805-v1:0': 'global.anthropic.claude-opus-5-5',
  'us.anthropic.claude-sonnet-4-20250514-v1:0': 'global.anthropic.claude-sonnet-5-5',
  // Legacy on Bedrock, so discovery hides it. Sonnet 5.5 is Anthropic's named replacement and
  // cheaper to serve ($3.30/$16.50 -> $2/$10 per 1M), with a 128K output cap against 4.5's 64K.
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0': 'global.anthropic.claude-sonnet-5-5',
  // Anthropic-hosted models
  'claude-3-5-sonnet-20241022': 'claude-sonnet-4-6',
  'claude-3-7-sonnet-20250219': 'claude-sonnet-4-6',
  'claude-sonnet-4-20250514': 'claude-sonnet-4-6',
  // Mirrors the Bedrock Sonnet 4.5 entry above: Anthropic retires the direct snapshot on
  // 2026-11-30 and names Sonnet 5.5 as the replacement, which is cheaper ($3/$15 -> $2/$10 per 1M).
  'claude-sonnet-4-5-20250929': 'claude-sonnet-5-5',
  // Mirrors the Bedrock Opus 4 / 4.1 entries above. The catalog hides both snapshots, so an
  // agent still pinned to one finds no model and fails. Opus 4.8 is cheaper ($15/$75 -> $5/$25).
  'claude-opus-4-20250514': 'claude-opus-4-8',
  'claude-opus-4-1-20250805': 'claude-opus-4-8',
  'claude-3-opus-20240229': 'claude-opus-4-8',
  // Deprecated by Anthropic on 2026-11-23; Opus 4.8 is the same price ($5/$25 per 1M).
  'claude-opus-4-5-20251101': 'claude-opus-4-8',
  'claude-3-haiku-20240307': 'claude-haiku-5-5',
  'claude-3-5-haiku-20241022': 'claude-haiku-5-5',
  // OpenAI-hosted models retired from the API (https://platform.openai.com/docs/deprecations).
  // These are past their shutdown date and 404 upstream, so a session/agent still pinned to
  // one must be upgraded here to avoid a hard API failure.
  'gpt-5-chat-latest': 'gpt-5.5',
  'gpt-5.1-chat-latest': 'gpt-5.5',
  // Gemini 2.5 Flash was retired upstream by Google and 404s ("no longer available to new
  // users"), so a pinned session hard-fails without this. Not gemini-3.5-flash, the capability
  // successor: at $1.50/$9.00 per 1M against 2.5 Flash's $0.30/$2.50 it would raise a user's
  // bill 5x on input. Gemini 3.1 Flash Lite is the cheapest current Gemini that keeps the
  // original's intent (thinking, vision, tools, 1M context) at $0.25/$1.50.
  'gemini-2.5-flash': 'gemini-3.1-flash-lite',
  // Google closed the 2.5 line to new users (no shutdown date) and points them at 3.1 Flash-Lite
  // and 3.5 Flash. Flash-Lite costs more ($0.10/$0.40 -> $0.25/$1.50 per 1M in/out). 2.5 Pro goes
  // to 3.8 Flash, not the now-deprecated 3.5 Flash: cheaper ($1.25/$10 -> $0.75/$3.75) and current.
  'gemini-2.5-pro': 'gemini-3.8-flash',
  'gemini-2.5-flash-lite': 'gemini-3.1-flash-lite',
  // Shut down by Google on 2026-03-09, so a pinned session hard-fails without this. Google names
  // 3.1 Pro Preview as the replacement, at the same price.
  'gemini-3-pro-preview': 'gemini-3.1-pro-preview',
  // xAI models superseded by Grok 4.5. These all still resolve upstream, so nothing here
  // prevents an API failure -- they are mapped because Grok 4.5 is cheaper AND strictly more
  // capable (reasoning, vision, 500K context, cache reads) than every one of them. Grok 3 in
  // particular has can_think:false and supportsVision:false at $3/$15 per 1M, against Grok
  // 4.5's $2/$6, so leaving a session pinned to it costs the user more for a worse answer.
  'grok-3': 'grok-4.5',
  'grok-3-fast': 'grok-4.5',
  'grok-2-1212': 'grok-4.5',
  'grok-2-vision-1212': 'grok-4.5',
  'grok-beta': 'grok-4.5',
  'grok-vision-beta': 'grok-4.5',
  // Deprecated by xAI on 2026-05-15. Cheaper below a 200K prompt ($2/$6 against $3/$15 per 1M);
  // above it Grok 4.5's input rate is $4, accepted for the only current Grok 4 successor.
  'grok-4-0709': 'grok-4.5',
  // Discontinued upstream by Moonshot: api.moonshot.ai no longer serves kimi-k2.5, so a pinned
  // session hard-fails without this. The admin model catalog replaces the direct K2.x line with
  // K3.1 Pro. It keeps vision and tools and has a 1M context, but raises cost
  // ($0.60/$3 -> $2/$10 per 1M) and cannot turn thinking off, so a session that ran k2.5 with
  // thinking off now also pays for reasoning tokens. Accepted: the admin catalog keeps no cheaper
  // direct Kimi active (the repo seed still lists K2.6 and K2.7 Code).
  'kimi-k2.5': 'kimi-k3.1-pro',
  // Grok 3 Mini, the cheaper budget target this used to name, is now deprecated in the catalog,
  // so Grok 4.5 is the only current xAI reasoning model left. It is a raise over Grok 3 Mini
  // Fast ($0.60/$4 -> $2/$6 per 1M), accepted because the alternative is a dead redirect.
  'grok-3-mini-fast': 'grok-4.5',
  // Deprecated by xAI on 2026-02-28 with no cheaper successor. Grok 4.5 raises input cost 6.7x and
  // output 12x ($0.30/$0.50 -> $2/$6 per 1M), accepted so a budget pin does not land on a retired model.
  'grok-3-mini': 'grok-4.5',
  // Scheduled OpenAI and Google sunsets, each held until its date by REDIRECT_NOT_BEFORE.
  // OpenAI names gpt-6.1-sol, superseded at the same price by 6.2 Sol: $2/$10 against $1.25/$10 per 1M.
  'gpt-5': 'gpt-6.2-sol',
  // Luna, OpenAI's cheapest current model, is its named replacement for nano, 4o and 4o mini. For mini
  // OpenAI names 6.1 Terra ($1/$5 per 1M); Luna keeps mini's vision, tools and context for less.
  // Nano rises from $0.05/$0.40 to $0.10/$0.50 per 1M; the other three get cheaper.
  'gpt-5-mini': 'gpt-6-luna',
  'gpt-5-nano': 'gpt-6-luna',
  'gpt-4o': 'gpt-6-luna',
  'gpt-4o-mini': 'gpt-6-luna',
  // OpenAI names the 2.6 Sunburst/Flare pair, which the catalog does not ship; 2.5 Sunburst is the same price.
  'gpt-image-2': 'gpt-image-2.5-sunburst',
  // Google names 3.1 Flash-Lite Image, which the catalog does not serve. 3.1 Flash Image is the
  // served flash-tier successor, at $0.50/$60 against $0.30/$30 per 1M.
  'gemini-2.5-flash-image': 'gemini-3.1-flash-image',
  // Google shuts Argon down on 2026-12-15 and routes its calls to Carbon itself; same $2/$10 per 1M.
  'gemini-4-argon': 'gemini-4-carbon',
};

/**
 * Map keys whose table entry is still served (not disabled) and carries a future deprecationDate,
 * with that date. The static map holds each until the same UTC day getAvailableModels stops listing
 * it (isModelDeprecated), so a model still served is never redirected early. Must equal the entry's
 * deprecationDate, which resolveDeprecatedModel.test.ts enforces. Image ids resolve through
 * SCHEDULED_IMAGE_MODEL_SUNSETS in common/src/schemas/openai.ts, which must agree with this.
 */
export const REDIRECT_NOT_BEFORE: Readonly<Record<string, string>> = {
  'gpt-5': '2026-12-11',
  'gpt-5-mini': '2026-12-11',
  'gpt-5-nano': '2026-12-11',
  'gpt-4o': '2027-01-14',
  'gpt-4o-mini': '2027-01-14',
  'gpt-image-2': '2027-02-10',
  'gemini-2.5-flash-image': '2027-03-15',
  'gemini-4-argon': '2026-12-15',
};

/**
 * Catalog-sourced successors, consulted ahead of the static map (sec 5.10).
 * Replaced wholesale on every refresh so a successor an operator reverted stops
 * redirecting; a catalog fetch that fails OR comes back empty simply never
 * calls the updater, leaving the previous overlay standing.
 */
let replacedByOverlay: ReadonlyMap<string, string> = new Map();

export function updateReplacedByOverlay(entries: ReadonlyMap<string, string> | Record<string, string>): void {
  replacedByOverlay = entries instanceof Map ? new Map(entries) : new Map(Object.entries(entries));
}

/** Test-only: back to the static map alone, i.e. the cold-start state. */
export function resetReplacedByOverlay(): void {
  replacedByOverlay = new Map();
}

/** Read-only view for the stale-reference report. */
export function replacedByOverlayEntries(): ReadonlyMap<string, string> {
  return replacedByOverlay;
}

/**
 * Chain length cap. A successor can itself have been retired since, so the walk
 * follows a->b->c, but a catalog cycle or a runaway chain must terminate at a
 * bounded, reproducible answer rather than the newest hop available.
 */
const MAX_RESOLUTION_HOPS = 5;

const staticSuccessorOf = (modelId: string): string | undefined => {
  const notBefore = REDIRECT_NOT_BEFORE[modelId];
  if (notBefore && !isModelDeprecated({ deprecationDate: notBefore })) return undefined;
  return DEPRECATED_MODEL_MAP[modelId];
};

const successorOf = (modelId: string): string | undefined =>
  replacedByOverlay.get(modelId) ?? staticSuccessorOf(modelId);

/**
 * The resolution walk without the operator warning. Index builders resolve every
 * known sunset id at once, and emitting a `[model-sunset]` line per entry would
 * bury the ones that mark real traffic being redirected.
 */
export function resolveSuccessorChain(modelId: string): string {
  let resolved = modelId;
  const visited = new Set<string>([modelId]);

  for (let hop = 0; hop < MAX_RESOLUTION_HOPS; hop++) {
    const next = successorOf(resolved);
    if (!next || visited.has(next)) break;
    visited.add(next);
    resolved = next;
  }

  return resolved;
}

export function resolveDeprecatedModelId(modelId: string, context?: string): string {
  const resolved = resolveSuccessorChain(modelId);

  if (resolved === modelId) return modelId;

  // One warning per resolution naming the endpoints, not one per hop: the
  // intermediate ids are bookkeeping, and the pair is what an operator greps.
  Logger.globalInstance.warn(
    `[model-sunset] Resolved deprecated model: ${modelId} -> ${resolved} (context: ${context ?? 'unknown'})`
  );
  // Alarmable counterpart to the warn above. Fire-and-forget, and safe to leave
  // floating: the emitter swallows everything, and every caller runs a full LLM
  // request after this, so the container stays alive long enough to flush.
  void recordDeprecatedModelRequest(modelId, resolved);
  return resolved;
}

/**
 * Backstop for a backend's complete(). Call sites resolve sunset ids themselves (see the note in
 * getLlmByModel), but a provider refuses a retired id outright, so one that slipped past them is
 * resolved here. The `[model-sunset]` line names the calling frames, since a hit means some call
 * site skipped resolveDeprecatedModelId and the log is the only way to find which one.
 */
export function resolveSunsetIdAtBackend(modelId: string, backend: string): string {
  if (resolveSuccessorChain(modelId) === modelId) return modelId;
  // Frames 0-2 are the Error line, this function and the backend's complete(); the caller follows.
  const callers = new Error().stack
    ?.split('\n')
    .slice(3, 6)
    .map(frame => frame.trim())
    .join(' <- ');
  return resolveDeprecatedModelId(modelId, `${backend} backstop, caller: ${callers || 'unknown'}`);
}

/** Statuses whose replacedBy is a live redirect rather than a plan. */
const SUNSET_STATUSES: ReadonlySet<string> = new Set(['deprecated', 'retired']);

/** Target statuses chat can still reach: a deprecated or retired target is walked on from. */
const CALLABLE_TARGET_STATUSES: ReadonlySet<string> = new Set(['active', 'deprecated', 'retired']);

/**
 * The overlay getAvailableModels installs: every catalog model that is both
 * sunset and names a successor. An active model carrying a replacedBy hint is a
 * plan for later, so it must not redirect traffic today. Neither does a
 * deprecated row whose deprecationDate is still ahead: it waits for that UTC day,
 * like REDIRECT_NOT_BEFORE. A retired row redirects whatever its dates say.
 * A successor chat cannot call (a dedicated-API model, or a catalog row such as
 * discovered/unlisted) is skipped. This ignores API keys on purpose: the overlay is global.
 */
export function catalogSuccessors(
  lifecycles: ReadonlyMap<string, { status?: string; replacedBy?: string; deprecationDate?: string }>,
  now: Date = new Date()
): Map<string, string> {
  const successors = new Map<string, string>();
  for (const [modelId, lifecycle] of lifecycles) {
    if (!lifecycle.replacedBy || !SUNSET_STATUSES.has(lifecycle.status ?? '')) continue;
    if (lifecycle.status === 'deprecated' && lifecycle.deprecationDate && !isModelDeprecated(lifecycle, now)) continue;
    const targetStatus = lifecycles.get(lifecycle.replacedBy)?.status;
    if (isDedicatedApiModel(lifecycle.replacedBy) || (targetStatus && !CALLABLE_TARGET_STATUSES.has(targetStatus))) {
      continue;
    }
    successors.set(modelId, lifecycle.replacedBy);
  }
  return successors;
}

/**
 * The client-facing view of both successor tables: every id that resolves to
 * something else, with display names for the pin and its replacement.
 *
 * The picker hides retired models, but a session's pinned `lastUsedModel` can
 * still point at one (or at a model that is merely superseded, not yet retired),
 * so the client needs to name that pin and offer its replacement rather than
 * silently resuming on it.
 *
 * Sources ids from the catalog overlay AND the static map, and resolves through
 * the same `successorOf` chain the server uses, so the replacement offered here
 * cannot diverge from the one a pinned request actually lands on.
 *
 * @param allModels pre-deprecation-filter list, used only to name pins the
 *   filter has already removed; an id absent here falls back to its raw id.
 * @param currentModels what the caller can actually run. A mapping whose target
 *   is missing from it (backend not configured, itself retired, private to
 *   someone else) is dropped rather than surfaced as a dead prompt.
 */
export function buildSupersededIndex(allModels: ModelInfo[], currentModels: ModelInfo[]): SupersededModelInfo[] {
  const nameOf = (id: string) => allModels.find(m => m.id === id)?.name ?? id;
  const sunsetIds = new Set([...replacedByOverlay.keys(), ...Object.keys(DEPRECATED_MODEL_MAP)]);

  return [...sunsetIds].flatMap(id => {
    const replacementId = resolveSuccessorChain(id);
    if (replacementId === id) return [];
    const replacement = currentModels.find(m => m.id === replacementId);
    if (!replacement) return [];
    return [{ id, name: nameOf(id), replacementId, replacementName: replacement.name }];
  });
}
