import { z } from 'zod';

/** The features an admin can give their own free-tier rule. */
export const FREE_TIER_FEATURES = [
  'chat',
  'voiceConversation',
  'tts',
  'soundEffects',
  'music',
  'image',
  'video',
] as const;

export const FreeTierFeatureSchema = z.enum(FREE_TIER_FEATURES);
export type FreeTierFeature = z.infer<typeof FreeTierFeatureSchema>;

const accessFields = {
  /** 'inherit' uses freeTierAllowedModels; a list replaces it for this feature. */
  models: z
    .union([
      z.literal('inherit'),
      z
        .array(z.string().trim().min(1))
        .min(1)
        .overwrite(ids => [...new Set(ids)]),
    ])
    .optional(),
  /** false refuses free accounts calling with an API key; absent allows them. */
  allowApiKey: z.boolean().optional(),
};

/** Every field is optional; an absent one keeps the platform-wide free-tier behaviour. */
export const FreeTierFeatureRuleSchema = z.strictObject({
  ...accessFields,
  /** Credits a free account may spend on this feature per UTC day; 0 is no limit. Cheap-lane chat has its own ceiling. */
  dailyLimit: z.int().min(0).optional(),
});
export type FreeTierFeatureRule = z.infer<typeof FreeTierFeatureRuleSchema>;

export const FreeTierVoiceRuleSchema = z.strictObject({
  ...accessFields,
  /** Call minutes a free account may use per UTC day; 0 is no limit. */
  dailyLimit: z.int().min(0).max(1440).optional(),
  /** Calls all free accounts together may hold open; 0 is none. Ignored while the platform has no call cap. */
  maxConcurrent: z.int().min(0).max(1000).optional(),
});

const FEATURE_RULE_SCHEMAS = {
  chat: FreeTierFeatureRuleSchema,
  voiceConversation: FreeTierVoiceRuleSchema,
  tts: FreeTierFeatureRuleSchema,
  soundEffects: FreeTierFeatureRuleSchema,
  music: FreeTierFeatureRuleSchema,
  image: FreeTierFeatureRuleSchema,
  video: FreeTierFeatureRuleSchema,
} satisfies Record<FreeTierFeature, z.ZodObject>;

export const FreeTierFeatureAccessSchema = z.strictObject(FEATURE_RULE_SCHEMAS).partial();
export type FreeTierFeatureAccess = z.infer<typeof FreeTierFeatureAccessSchema>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseStoredJson(stored: unknown): unknown {
  if (typeof stored !== 'string') return stored;
  if (stored.trim() === '') return undefined;
  try {
    return JSON.parse(stored);
  } catch {
    return stored;
  }
}

const usableModelIds = (stored: unknown): string[] =>
  (Array.isArray(stored) ? stored : []).flatMap(id => (typeof id === 'string' && id.trim() ? [id.trim()] : []));

/** What an unreadable field becomes: a dailyLimit reads as 1, since 0 would lift the limit. */
const STRICTEST = { allowApiKey: false, dailyLimit: 1, maxConcurrent: 0 } as const;

function strictestRule(feature: FreeTierFeature) {
  const { shape } = FEATURE_RULE_SCHEMAS[feature];
  return Object.fromEntries(Object.entries(STRICTEST).filter(([field]) => field in shape));
}

/**
 * Reads a stored freeTierFeatureAccess value, which another release may have written: whatever this one cannot
 * use is dropped on its own and named in `discarded`. An unreadable `models` keeps only its usable ids, so it
 * never opens more than the list it stands for; any other unreadable field takes its STRICTEST value, as every
 * field but `models` does when the rule or the whole value is unreadable (those keep the platform allowlist).
 * Writes go through FreeTierFeatureAccessSchema.
 */
export function readStoredFreeTierFeatureAccess(stored: unknown): {
  rules: FreeTierFeatureAccess;
  discarded: string[];
} {
  const value = parseStoredJson(stored);
  if (value === undefined || value === null) return { rules: {}, discarded: [] };
  if (!isPlainObject(value)) {
    const rules = Object.fromEntries(FREE_TIER_FEATURES.map(feature => [feature, strictestRule(feature)]));
    return { rules, discarded: ['(whole value)'] };
  }

  const rules: FreeTierFeatureAccess = {};
  const discarded: string[] = [];
  for (const [key, storedRule] of Object.entries(value)) {
    const feature = FreeTierFeatureSchema.safeParse(key);
    if (!feature.success) {
      discarded.push(key);
      continue;
    }
    if (!isPlainObject(storedRule)) {
      Object.assign(rules, { [feature.data]: strictestRule(feature.data) });
      discarded.push(key);
      continue;
    }
    const shape: Record<string, z.ZodType> = FEATURE_RULE_SCHEMAS[feature.data].shape;
    const rule: Record<string, unknown> = {};
    for (const [field, fieldValue] of Object.entries(storedRule)) {
      const parsed = Object.hasOwn(shape, field) ? shape[field].safeParse(fieldValue) : undefined;
      if (parsed?.success) {
        rule[field] = parsed.data;
        continue;
      }
      discarded.push(`${key}.${field}`);
      if (parsed)
        rule[field] = field === 'models' ? usableModelIds(fieldValue) : STRICTEST[field as keyof typeof STRICTEST];
    }
    Object.assign(rules, { [feature.data]: rule });
  }
  return { rules, discarded };
}

/** Model ids open to free accounts. `textModelsOpen` also opens every model the catalog reports as text. */
export type FreeTierModelSet = ReadonlySet<string> & { readonly textModelsOpen?: boolean };

/**
 * What a free-tier check is for. Derive `viaApiKey` from the server's own auth result, never from request input.
 * `directApi` marks a call made through the completions endpoint, whatever credential it carries: the blocked-model
 * list applies to it as to an API key call, while the rules about keys themselves (`allowApiKey`) do not. The server
 * sets it by entry point or by the client its session was issued to.
 */
export type FreeTierCall = { feature?: FreeTierFeature; viaApiKey?: boolean; directApi?: boolean };

/** Admission context for work an API key started that later runs without that key. */
export const ApiKeyModelAdmissionSchema = z.object({ adminRoleWithheld: z.boolean() });
export type ApiKeyModelAdmission = z.infer<typeof ApiKeyModelAdmissionSchema>;

/**
 * The models a free account may use for one call. Without a feature, or without a rule for it, this is
 * `platformModels` itself. A custom list is exhaustive, so it also drops `textModelsOpen`.
 */
export function resolveFreeTierModels(
  platformModels: FreeTierModelSet,
  rules: FreeTierFeatureAccess | undefined,
  { feature, viaApiKey }: FreeTierCall = {}
): FreeTierModelSet {
  const rule = feature && rules?.[feature];
  if (!rule) return platformModels;
  if (viaApiKey && rule.allowApiKey === false) return new Set();
  if (rule.models === undefined || rule.models === 'inherit') return platformModels;
  return new Set(rule.models);
}
