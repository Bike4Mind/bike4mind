import type { DecisionModelCapabilities, DecisionModelLimits } from './types';

/**
 * Platform ceilings, enforced by the request schema and visible in OpenAPI. Per-model caps in the catalog can only
 * tighten these; `validateDecisionRequest` enforces them and names the cap.
 */
export const DECISION_PLATFORM_LIMITS = {
  maxQuestions: 50,
  maxChoices: 64,
  minLevels: 2,
  maxLevels: 10,
  maxImages: 8,
  /** Per text field and per serialized `json` part, in characters. */
  maxTextLength: 256 * 1024,
} as const;

const PLATFORM_CAPS: Omit<DecisionModelLimits, 'maxInputTokens' | 'maxImageDimension'> = {
  maxQuestions: DECISION_PLATFORM_LIMITS.maxQuestions,
  maxChoices: DECISION_PLATFORM_LIMITS.maxChoices,
  maxLevels: DECISION_PLATFORM_LIMITS.maxLevels,
  maxImages: DECISION_PLATFORM_LIMITS.maxImages,
};

// Snap's 384K context and image formats are documented at docs.subq.ai/endpoints/decisions-api. The question,
// choice and image-count limits there exceed the platform's. Its image guide recommends downscaling above ~1.6 MP.
// Standard rates from docs.subq.ai/using-the-api/release-notes#subq-snap-13.
const SUBQ_SNAP_1_3 = {
  provider: 'subq',
  protocol: 'systemOne',
  displayName: 'SubQ Snap 1.3',
  limits: { ...PLATFORM_CAPS, maxInputTokens: 393_216, maxImageDimension: 1264 },
  pricing: { usdPerMillionInputTokens: 0.04, usdPerMillionOutputTokens: 0, usdPerMillionImageInputTokens: 0.08 },
} satisfies DecisionModelCapabilities;

// Adding a model: append its id here, then TypeScript forces a declaration in DECISION_MODEL_CATALOG. Every entry must
// be a real decision model: a chat model asked for a probability returns uncalibrated numbers.
export const DECISION_MODEL_IDS = [
  'test-decisions',
  'gpt-6-luna',
  'jev-1.13.0',
  'jev-latest',
  'subq-snap-1.3',
  'subq-snap-latest',
] as const;
export type DecisionModelId = (typeof DECISION_MODEL_IDS)[number];

export const DECISION_MODEL_CATALOG: Record<DecisionModelId, DecisionModelCapabilities> = {
  // Deterministic and free; registered only when ENABLE_TEST_DECISION_PROVIDER=true (never in production).
  'test-decisions': {
    provider: 'test',
    protocol: 'test',
    displayName: 'Test decisions (non-production)',
    limits: { ...PLATFORM_CAPS, maxInputTokens: 64_000, maxImageDimension: 1024 },
    pricing: { usdPerMillionInputTokens: 0, usdPerMillionOutputTokens: 0 },
  },
  // OpenAI publishes no per-request caps yet, so the platform ceilings apply. It reports no versioned id either:
  // the response `model` is `gpt-6-luna`, so there is nothing to pin to until it does.
  'gpt-6-luna': {
    provider: 'openai',
    protocol: 'openaiDecisions',
    displayName: 'GPT-6 Luna',
    limits: { ...PLATFORM_CAPS, maxInputTokens: 64_000, maxImageDimension: 2000 },
    pricing: { usdPerMillionInputTokens: 0.1, usdPerMillionOutputTokens: 0 },
  },
  // Text only. Rate from docs.typesafe.ai/models.md: $42 per billion input tokens, output free.
  // Jev caps state plus the longest question at 32k tokens (docs.typesafe.ai/models.md); the 64k ceiling never binds.
  'jev-1.13.0': {
    provider: 'typesafe',
    protocol: 'systemOne',
    displayName: 'Jev 1.13',
    limits: { ...PLATFORM_CAPS, maxImages: 0, maxInputTokens: 32_000, maxImageDimension: 0 },
    pricing: { usdPerMillionInputTokens: 0.042, usdPerMillionOutputTokens: 0 },
  },
  // Same 32k cap as the pinned version it aliases.
  'jev-latest': {
    provider: 'typesafe',
    protocol: 'systemOne',
    displayName: 'Jev (latest)',
    aliasOf: 'jev-1.13.0',
    limits: { ...PLATFORM_CAPS, maxImages: 0, maxInputTokens: 32_000, maxImageDimension: 0 },
    pricing: { usdPerMillionInputTokens: 0.042, usdPerMillionOutputTokens: 0 },
  },
  'subq-snap-1.3': SUBQ_SNAP_1_3,
  // aliasOf from docs.subq.ai/using-the-api/models: SubQ answers with the alias itself.
  'subq-snap-latest': {
    ...SUBQ_SNAP_1_3,
    displayName: 'SubQ Snap (latest)',
    aliasOf: 'subq-snap-1.3',
  },
};

// The wire `model` is a plain string (as for video models), so retiring or adding an id never changes the published
// request schema; an id outside the catalog is a 422 `model_unavailable`, the same as one this deployment does not serve.
export const isDecisionModelId = (id: string): id is DecisionModelId => Object.hasOwn(DECISION_MODEL_CATALOG, id);

export const getDecisionModelCapabilities = (id: DecisionModelId): DecisionModelCapabilities =>
  DECISION_MODEL_CATALOG[id];
