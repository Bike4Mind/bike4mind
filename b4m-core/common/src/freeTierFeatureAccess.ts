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

/** Every field is optional; an absent one keeps the platform-wide free-tier behaviour. */
export const FreeTierFeatureRuleSchema = z.strictObject({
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
});
export type FreeTierFeatureRule = z.infer<typeof FreeTierFeatureRuleSchema>;

export const FreeTierFeatureAccessSchema = z.partialRecord(FreeTierFeatureSchema, FreeTierFeatureRuleSchema);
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

/**
 * Reads a stored freeTierFeatureAccess value, which another release may have written: whatever this one cannot
 * use is dropped on its own and named in `discarded`. An unreadable `models` keeps only its usable ids, so it
 * never opens more than the list it stands for. An unreadable switch, rule or whole value refuses API keys;
 * a rule or value unreadable as a whole keeps the platform allowlist. Writes go through FreeTierFeatureAccessSchema.
 */
export function readStoredFreeTierFeatureAccess(stored: unknown): {
  rules: FreeTierFeatureAccess;
  discarded: string[];
} {
  const value = parseStoredJson(stored);
  if (value === undefined || value === null) return { rules: {}, discarded: [] };
  if (!isPlainObject(value)) {
    const rules = Object.fromEntries(FREE_TIER_FEATURES.map(feature => [feature, { allowApiKey: false }]));
    return { rules, discarded: ['(whole value)'] };
  }

  const rules: FreeTierFeatureAccess = {};
  const discarded: string[] = [];
  const { models: modelsSchema, allowApiKey: allowApiKeySchema } = FreeTierFeatureRuleSchema.shape;
  for (const [key, storedRule] of Object.entries(value)) {
    const feature = FreeTierFeatureSchema.safeParse(key);
    if (!feature.success) {
      discarded.push(key);
      continue;
    }
    if (!isPlainObject(storedRule)) {
      rules[feature.data] = { allowApiKey: false };
      discarded.push(key);
      continue;
    }
    const rule: FreeTierFeatureRule = {};
    for (const [field, fieldValue] of Object.entries(storedRule)) {
      if (field === 'models') {
        const models = modelsSchema.safeParse(fieldValue);
        rule.models = models.success ? models.data : usableModelIds(fieldValue);
        if (!models.success) discarded.push(`${key}.${field}`);
      } else if (field === 'allowApiKey') {
        const allowApiKey = allowApiKeySchema.safeParse(fieldValue);
        rule.allowApiKey = allowApiKey.success ? allowApiKey.data : false;
        if (!allowApiKey.success) discarded.push(`${key}.${field}`);
      } else {
        discarded.push(`${key}.${field}`);
      }
    }
    rules[feature.data] = rule;
  }
  return { rules, discarded };
}

/** Model ids open to free accounts. `textModelsOpen` also opens every model the catalog reports as text. */
export type FreeTierModelSet = ReadonlySet<string> & { readonly textModelsOpen?: boolean };

/** What a free-tier check is for. Derive `viaApiKey` from the server's own auth result, never from request input. */
export type FreeTierCall = { feature?: FreeTierFeature; viaApiKey?: boolean };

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
