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

/** Model ids open to free accounts. `textModelsOpen` also opens every model the catalog reports as text. */
export type FreeTierModelSet = ReadonlySet<string> & { readonly textModelsOpen?: boolean };

/** What a free-tier check is for. Derive `viaApiKey` from the server's own auth result, never from request input. */
export type FreeTierCall = { feature?: FreeTierFeature; viaApiKey?: boolean };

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
