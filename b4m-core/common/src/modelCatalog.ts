import { ModelBackend } from './models';
import type { ModelInfo, ModelName } from './models';
import { API_SURFACE_KEYS } from './types/entities/ModelCatalogTypes';
import type { ApiSurface, ModelRecord } from './types/entities/ModelCatalogTypes';

/**
 * Output cap used when a record does not declare maxOutputTokens. Under-requesting
 * truncates one long answer (visible and retryable); over-requesting 400s the whole
 * turn, so the unknown case degrades to the recoverable side.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/**
 * max_tokens floor for adaptive reasoning models (Claude 4.7+/Opus 5). These
 * models self-manage extended thinking *within* max_tokens, which is a ceiling
 * (they stop at end_turn), not a target - so a larger floor costs nothing on
 * short replies but keeps reasoning from consuming the whole budget and leaving
 * no room for the visible answer. Both paths that size an adaptive model's output
 * budget read it (llm-adapters thinkingParams.ts): buildThinkingParams (thinking
 * explicitly enabled) and resolveOutputMaxTokens (the default when a caller names no
 * budget; an explicit budget below it is honored and only logged, see
 * belowReasoningFloor). The client's Max output tokens slider warns below it.
 */
export const ADAPTIVE_THINKING_MAX_TOKENS_FLOOR = 64_000;

/**
 * Input headroom the chat path holds back on top of a request's reserved output.
 * safeInputWindow (ChatCompletionProcess) subtracts it, so a text entry whose output
 * reserve leaves less than this has no room for a prompt at all.
 */
export const CONTEXT_WINDOW_SAFETY_BUFFER_TOKENS = 1000;

/**
 * Fallback context window for a media row whose catalog value is not usable (a discovery feed's
 * literal 0, meaning "not applicable" rather than a real budget - see isMediaModelType). Shared by
 * effectiveContextWindow (@bike4mind/utils, server) and useTokenLimits (apps/client, browser) so
 * the two do not drift onto different placeholder numbers for the same "unknown" case.
 */
export const DEFAULT_UNKNOWN_CONTEXT_WINDOW = 200000;

/**
 * The model types this build's ModelInfo consumers narrow on. ModelRecord.type is
 * wider (embedding / tts / realtime-voice), so the read path drops and counts any
 * record outside this set: an old build must degrade to "I do not see the new video
 * models", never to a runtime narrowing failure.
 */
export const MODEL_INFO_TYPES = ['text', 'image', 'speech-to-text', 'video'] as const;

export type ModelInfoType = (typeof MODEL_INFO_TYPES)[number];

type Expect<T extends true> = T;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/**
 * Compile-time guard: MODEL_INFO_TYPES must stay the exact ModelInfo.type union.
 * When ModelInfo.type widens, this breaks the build so the drop rule above is
 * revisited instead of silently filtering out a type consumers now handle.
 */
export type ModelInfoTypesMatchModelInfo = Expect<Equals<ModelInfoType, ModelInfo['type']>>;

/** A record this build can render as a ModelInfo. */
export type RenderableModelRecord = Omit<ModelRecord, 'type'> & { type: ModelInfoType };

export const isRenderableModelType = (type: string): type is ModelInfoType =>
  (MODEL_INFO_TYPES as readonly string[]).includes(type);

/**
 * Whether a ModelInfo type returns media (image/video) rather than tokens. Shared by
 * safeInputWindow/effectiveContextWindow (@bike4mind/utils, server) and useTokenLimits
 * (apps/client, browser) so "what counts as media" cannot drift between the two halves of the
 * same guard - both need it, and common is the one package already safe to import from either.
 */
export const isMediaModelType = (type: ModelInfo['type']): boolean => type === 'image' || type === 'video';

/**
 * The modalities promptMeta.model.type is allowed to record. Deliberately NARROWER than
 * MODEL_INFO_TYPES: 'speech-to-text' is served by its own transcription route, never by a
 * completion, so recording it would put a value in the field that no reader narrows on.
 * PromptMetaModelSchema.type (schemas/promptMeta) builds its z.enum from this const, and
 * QuestModelType (apps/client admin reporting) is an alias of the type - one source, three uses.
 */
export const PROMPT_META_MODEL_TYPES = ['text', 'image', 'video'] as const;

export type PromptMetaModelType = (typeof PROMPT_META_MODEL_TYPES)[number];

/**
 * Compile-time guard: every member must be a real ModelInfo type, so the completion write path can
 * NARROW a catalog type into this union rather than cast into it. Breaks the build if the two
 * unions drift apart - which is how the unchecked cast went unnoticed in the first place.
 */
export type PromptMetaModelTypesAreModelInfoTypes = Expect<PromptMetaModelType extends ModelInfoType ? true : false>;

/**
 * Whether a type is one a completion may record. Takes a bare string, like isRenderableModelType:
 * the write path narrows a ModelInfo['type'] with it, and the read path screens a value that came
 * back from Mongo, where the subschema is an unconstrained String.
 */
export const isPromptMetaModelType = (type: string): type is PromptMetaModelType =>
  (PROMPT_META_MODEL_TYPES as readonly string[]).includes(type);

/**
 * Compile-time guard (T1): toModelInfo must turn a record carrying only the
 * required fields into a complete ModelInfo. If ModelInfo gains a required field
 * that no default covers, this stops compiling until someone decides where the
 * field comes from. Test files are outside tsconfig's include, so the assertion
 * lives here to be enforced by `pnpm turbo:typecheck`.
 */
type MinimalModelRecord = Pick<RenderableModelRecord, 'id' | 'vendor' | 'backend' | 'type' | 'name' | 'contextWindow'>;

export type ToModelInfoIsTotal = Expect<
  typeof toModelInfo extends (record: MinimalModelRecord) => ModelInfo ? true : false
>;

/**
 * Every reason discovery writes on its own refusal starts with this prefix, so a reader can tell a
 * disable discovery invented from one a provider reported ("not entitled in this AWS account").
 * The discovery service's promotion.ts builds its verdicts from it; the catalog merge reads it to
 * decide whether an unpromoted row's disable is a placeholder curation may reclaim.
 */
export const DISCOVERY_VERDICT_PREFIX = 'discovered, ';

/** The disable reason toModelInfo gives a record whose lifecycle says retired and that states no other reason. */
export const RETIRED_BY_PROVIDER_REASON = 'retired by the provider';

export const isDiscoveryVerdict = (reason: unknown): reason is string =>
  typeof reason === 'string' && reason.startsWith(DISCOVERY_VERDICT_PREFIX);

/**
 * The record -> ModelInfo adapter: one place where every ModelInfo field a
 * catalog record does not carry gets its default. Each default degrades to the
 * visible, recoverable behavior rather than the silent or expensive one.
 *
 * Pricing is never sourced here: applyModelPriceCatalog overlays the ModelPrice
 * rows afterwards, and an empty map trips the [UNPRICED_MODEL] alarm on first
 * billed use, which is the intended fail-loud path.
 */
export function toModelInfo(record: RenderableModelRecord): ModelInfo {
  // Either owner can block a model and neither can clear the other's block:
  // operators write disabled, discovery writes autoDisabled. 'retired' blocks it
  // too: a deprecationDate hides a model once it passes, but a row stating
  // retired WITHOUT one would leave a model the provider no longer serves in
  // every picker, to fail at dispatch. 'deprecated' deliberately does not block -
  // a deprecated model is callable right up to its date.
  const retired = record.lifecycle?.status === 'retired';
  const disabled = record.disabled === true || record.autoDisabled === true || retired;

  return {
    // ModelInfo.id is still the ModelName union; widening it to string is the
    // consumer-migration phase, and the adapters already cast live ids this way.
    id: record.id as ModelName,
    type: record.type,
    name: record.name,
    backend: record.backend,
    contextWindow: record.contextWindow,
    max_tokens: record.maxOutputTokens ?? Math.min(record.contextWindow, DEFAULT_MAX_OUTPUT_TOKENS),
    // Stamped only on the substituted cap, so an absent flag keeps meaning "declared" for
    // every ModelInfo built outside this adapter. Downstream sizing needs the two apart:
    // a derived cap is a placeholder, and clamping to it re-pins a model that reasons
    // inside its output budget at the value that truncates the answer.
    ...(record.maxOutputTokens === undefined ? { maxOutputTokensDerived: true } : {}),
    pricing: {},
    can_stream: record.canStream,
    can_think: record.reasoning?.supported ?? false,
    thinkingStyle: toThinkingStyle(record),
    ...(record.reasoning?.supported === true && record.reasoning.style === 'openai-effort'
      ? { openaiReasoningEffort: true as const }
      : {}),
    ...(record.reasoning?.effortIncompatibleWithTools !== undefined
      ? { effortIncompatibleWithTools: record.reasoning.effortIncompatibleWithTools }
      : {}),
    // The dispatch group rides through to the runtime unchanged: getLlmByModel
    // routes on adapterFamily and the request builders read dispatchProfile.
    // Absent stays absent - that is what keeps a seeded model on the adapter
    // tables' behavior.
    adapterFamily: record.adapterFamily,
    dispatchProfile: record.dispatchProfile,
    // Absent stays absent too: resolveApiSurface tells "no row said" apart from a stated false.
    ...statedApiSurface(record),
    ...(record.temperatureMode === 'unsupported' ? { acceptsSamplingParams: false } : {}),
    supportsVision: record.supportsVision,
    supportsTools: record.supportsTools,
    supportsImageVariation: record.supportsImageVariation ?? false,
    supportsSafetyTolerance: record.supportsSafetyTolerance,
    freeToRun: record.freeToRun,
    private: record.private ?? false,
    disabled,
    disabledReason:
      record.disabledReason ?? record.autoDisabledReason ?? (retired ? RETIRED_BY_PROVIDER_REASON : undefined),
    // Absent means "not filtered": deprecation is never inferred by the adapter.
    isSuperseded: record.lifecycle?.isSuperseded,
    deprecationDate: record.lifecycle?.deprecationDate,
    replacedBy: record.lifecycle?.replacedBy,
    trainingCutoff: record.trainingCutoff,
    releaseDate: record.releaseDate,
    logoFile: record.logoFile,
    rank: record.rank,
    description: record.description,
    isSlowModel: record.isSlowModel,
  };
}

/** The apiSurface flags a record or ModelInfo actually states, and no others. */
export function statedApiSurface(source: Partial<Record<keyof ApiSurface, unknown>>): Partial<ApiSurface> {
  const stated: Partial<ApiSurface> = {};
  for (const key of API_SURFACE_KEYS) {
    const value = source[key];
    if (typeof value === 'boolean') stated[key] = value;
  }
  return stated;
}

/**
 * ModelInfo.thinkingStyle only describes the two Anthropic request shapes. Other
 * reasoning styles map to undefined rather than to a wrong shape; the backends
 * treat unset as their own default. OpenAI's style rides on openaiReasoningEffort.
 */
function toThinkingStyle(record: RenderableModelRecord): ModelInfo['thinkingStyle'] {
  switch (record.reasoning?.style) {
    case 'anthropic-adaptive':
      return 'adaptive';
    case 'anthropic-legacy':
      return 'legacy';
    default:
      return undefined;
  }
}

type ReasoningStyle = NonNullable<ModelRecord['reasoning']>['style'];

function fromThinkingStyle(info: ModelInfo): ReasoningStyle {
  if (info.thinkingStyle === 'adaptive') return 'anthropic-adaptive';
  if (info.thinkingStyle === 'legacy') return 'anthropic-legacy';
  if (info.openaiReasoningEffort === true) return 'openai-effort';
  return undefined;
}

/** Who makes the model, when the id namespace says so: [region.]<vendor>.<model>. */
const BEDROCK_REGION_PREFIX = /^(us|eu|apac|global)\./;

/**
 * The single definition of the Bedrock cross-region scope prefixes (`us.`, `eu.`,
 * `apac.`, `global.`). Every consumer that needs to recognise or strip one must
 * use these so a newly added scope is picked up everywhere at once. Other regions
 * exist in aggregator key space (`jp.`, `au.`) but our ids never use them, so
 * leaving those unstripped costs a duplicate index entry, never a wrong match.
 */
export function isBedrockRegionProfileId(modelId: string): boolean {
  return BEDROCK_REGION_PREFIX.test(modelId);
}

export function stripBedrockRegionPrefix(modelId: string): string {
  return modelId.replace(BEDROCK_REGION_PREFIX, '');
}

/**
 * The foundation-model id behind a Bedrock inference-profile id, or null when the
 * id carries no region prefix. `ListFoundationModels` lists bare foundation ids
 * (`anthropic.claude-sonnet-4-6`) only; a cross-region inference profile
 * (`us.`/`eu.`/`apac.`/`global.`) is a separate id that listing never mentions, so
 * discovery has to sight a profile id through the foundation id it is built from.
 */
export function bedrockFoundationIdOf(modelId: string): string | null {
  return isBedrockRegionProfileId(modelId) ? stripBedrockRegionPrefix(modelId) : null;
}

/**
 * Agentic models (deep research, computer use) that need a dedicated API or a mandatory tool,
 * so a plain text call fails. Discovery types them as text, hence the id match.
 */
export const isDedicatedApiModel = (modelId: string): boolean =>
  /(?:^|[-_.:/\s])(?:deep-research|computer-use)(?:[-_.:/\s]|$)/i.test(modelId);

const VENDOR_BY_BACKEND: Record<ModelBackend, string> = {
  [ModelBackend.OpenAI]: 'openai',
  [ModelBackend.Anthropic]: 'anthropic',
  [ModelBackend.Gemini]: 'google',
  [ModelBackend.XAI]: 'xai',
  // Vendor, not backend: Bedrock-served Kimi carries the same 'moonshotai'
  // vendor while routing through ModelBackend.Bedrock.
  [ModelBackend.Kimi]: 'moonshotai',
  // Matches the `deepseek.` prefix the Bedrock-served rows resolve to, so both
  // tiers file under one vendor in the admin dashboard.
  [ModelBackend.DeepSeek]: 'deepseek',
  [ModelBackend.SubQ]: 'subquadratic',
  [ModelBackend.BFL]: 'black-forest-labs',
  [ModelBackend.AWS]: 'amazon',
  [ModelBackend.VoyageAI]: 'voyageai',
  [ModelBackend.Ollama]: 'ollama',
  [ModelBackend.OpenAICompatible]: 'local',
  [ModelBackend.LocalImage]: 'local',
  // Bedrock hosts other people's models; the id prefix below is the real answer.
  [ModelBackend.Bedrock]: 'amazon',
};

/**
 * ModelInfo carries no vendor (that is one of the four disagreeing taxonomies
 * this catalog replaces), so the inverse adapter derives it: the backend answers
 * it for direct providers, and for Bedrock the id namespace does.
 */
/**
 * Bedrock id prefixes that name the same maker as a different string. AWS spells
 * Kimi K2.5 `moonshotai.` and K2 Thinking `moonshot.`, so the raw prefix would
 * file one vendor's two models under two vendors and split them in the admin
 * dashboard. Canonicalized to the spelling the direct backend and the models.dev
 * provider both use.
 */
const BEDROCK_VENDOR_ALIASES: Readonly<Record<string, string>> = {
  moonshot: 'moonshotai',
};

export function inferVendor(info: Pick<ModelInfo, 'id' | 'backend'>): string {
  if (info.backend === ModelBackend.Bedrock) {
    const withoutRegion = stripBedrockRegionPrefix(String(info.id));
    const dot = withoutRegion.indexOf('.');
    if (dot > 0) {
      const prefix = withoutRegion.slice(0, dot);
      return BEDROCK_VENDOR_ALIASES[prefix] ?? prefix;
    }
  }
  return VENDOR_BY_BACKEND[info.backend] ?? String(info.backend);
}

/**
 * ModelInfo -> ModelRecord, the inverse of toModelInfo. Two callers: the
 * fallback seed generator (adapter literals become seed rows) and the merge's
 * base tier (a seeded model becomes a record that a catalog row can then claim
 * groups of).
 *
 * `pricing` has no ModelInfo spelling here and is deliberately absent rather
 * than guessed: catalog rows never carry it. The dispatch group round-trips
 * (ModelInfo carries it since dispatch consumes it), but no feed may author it -
 * a wrong value there mis-routes a request, so it stays seed- or
 * operator-sourced, or comes from the seed-side DispatchResolver.
 *
 * Round-tripping normalizes the optional booleans toModelInfo defaults
 * (can_think, private, disabled, supportsImageVariation): undefined becomes an
 * explicit false. That is only observable for a model whose merged record a
 * catalog row actually owns a group of.
 */
export function toModelRecord(info: ModelInfo): RenderableModelRecord {
  return {
    id: info.id,
    vendor: inferVendor(info),
    backend: info.backend,
    type: info.type,
    name: info.name,
    contextWindow: info.contextWindow,
    // A derived cap is not the model's belief about itself, so it must not be written back
    // as though the row declared it - that would launder the default into catalog data.
    maxOutputTokens: info.maxOutputTokensDerived === true ? undefined : info.max_tokens,
    canStream: info.can_stream,
    // Omitted when the source said nothing about thinking: asserting
    // `supported: false` would claim the reasoning group and turn every silent
    // model's can_think from undefined into an explicit false.
    reasoning:
      info.can_think === undefined &&
      info.thinkingStyle === undefined &&
      info.openaiReasoningEffort === undefined &&
      info.effortIncompatibleWithTools === undefined
        ? undefined
        : {
            supported: info.can_think === true,
            style: fromThinkingStyle(info),
            ...(info.effortIncompatibleWithTools !== undefined
              ? { effortIncompatibleWithTools: info.effortIncompatibleWithTools }
              : {}),
          },
    adapterFamily: info.adapterFamily,
    dispatchProfile: info.dispatchProfile,
    ...statedApiSurface(info),
    ...(info.acceptsSamplingParams === false ? { temperatureMode: 'unsupported' as const } : {}),
    supportsVision: info.supportsVision,
    supportsTools: info.supportsTools,
    supportsImageVariation: info.supportsImageVariation,
    supportsSafetyTolerance: info.supportsSafetyTolerance,
    lifecycle: {
      ...(info.isSuperseded !== undefined ? { isSuperseded: info.isSuperseded } : {}),
      ...(info.deprecationDate
        ? { status: 'deprecated' as const, deprecationDate: info.deprecationDate }
        : { status: 'active' as const }),
      ...(info.replacedBy ? { replacedBy: info.replacedBy } : {}),
    },
    description: info.description,
    logoFile: info.logoFile,
    rank: info.rank,
    isSlowModel: info.isSlowModel,
    trainingCutoff: info.trainingCutoff,
    releaseDate: info.releaseDate,
    private: info.private,
    freeToRun: info.freeToRun,
    // ModelInfo.disabled is the OR of both owners; the inverse can only attribute
    // it to the operator-owned field. Discovery is the sole writer of autoDisabled
    // and never round-trips through ModelInfo.
    disabled: info.disabled,
    disabledReason: info.disabledReason,
  };
}
