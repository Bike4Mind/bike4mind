import { z } from 'zod';
import { PENDING_FREE_CREDITS_TAG } from '../constants/user';
import { DEVELOPER_USER_TAGS } from './user';
import { QA_INGEST_USER_TAG } from './qa';

/**
 * Public mail providers that must never be configured as a partner signup rule
 * - a grant on one of these would hand paid entitlements + credits to anyone
 * with a free mailbox. Rejected on save (not exhaustive; the highest-volume
 * consumer domains). Kept lowercase for direct comparison against a normalized
 * domain.
 */
export const DISALLOWED_SIGNUP_RULE_DOMAINS: readonly string[] = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'ymail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'mail.com',
  'yandex.com',
  'zoho.com',
];

/**
 * Tags that gate privileged access elsewhere (developer, tavern, QA ingest, LLM/quest debug,
 * opti rapid-reply). Lowercase: some gates match case-insensitively, so every casing is blocked.
 */
export const RESERVED_PARTNER_RULE_TAGS: readonly string[] = [
  ...DEVELOPER_USER_TAGS.map(tag => tag.toLowerCase()),
  'tavern',
  QA_INGEST_USER_TAG,
  'debugllmendpoint',
  'debugquestmaster',
  'debugprojectnotebookfeature',
  'opti',
];

/** Normalize a domain the same way the entitlement layer does (trim + lowercase). */
export const normalizeSignupRuleDomain = (value: string): string => value.trim().toLowerCase();

/**
 * A bare email domain: at least one label, a dot, and a TLD. Rejects a leading
 * `@`, whitespace, and full email addresses - the admin enters `partner.com`,
 * not `user@partner.com`.
 */
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Domain is required')
  .max(253, 'Domain is too long')
  // Each label is [a-z0-9] bounded (no leading/trailing hyphen, so `partner-.com` is rejected),
  // one or more labels, then a 2+ letter TLD. Rejects full emails, paths, and edge-hyphens.
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, 'Enter a bare domain like partner.com (no @ or path)')
  .refine(domain => !DISALLOWED_SIGNUP_RULE_DOMAINS.includes(domain), {
    message: 'Public mail providers (gmail.com, etc.) cannot be a partner domain',
  });

/** Entitlement key token: lowercase, matches the registry `normalizeTag` shape. */
export const entitlementKeySchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'Entitlement key cannot be empty')
  .max(128, 'Entitlement key is too long');

// Shared field schemas so create and update validate identically (DRY) without
// the update path inheriting create's defaults.
export const entitlementKeysSchema = z.array(entitlementKeySchema).max(20, 'Too many entitlements');
/** When set, the package supplies the signup credits (and its caps) instead of signupCredits. */
const grantPackageIdSchema = z.string().trim().min(1, 'Grant package id is required').nullable();

const signupCreditsSchema = z.number().int('Credits must be a whole number').min(0, 'Credits cannot be negative');
const userTagSchema = z
  .string()
  .trim()
  .min(1, 'Tag cannot be empty')
  .max(128, 'Tag is too long')
  // System-managed: stamping it at signup would re-mark a verified user as awaiting free credits.
  .refine(tag => tag !== PENDING_FREE_CREDITS_TAG, { message: `"${PENDING_FREE_CREDITS_TAG}" is a reserved tag` })
  // Privileged tags outlive the rule, so they are never domain-wide grants.
  .refine(tag => !RESERVED_PARTNER_RULE_TAGS.includes(tag.toLowerCase()), {
    message: 'Developer, tavern, QA, debug and opti tags are reserved',
  });
// Duplicates are dropped rather than rejected; the grant merges with $addToSet regardless.
const tagsSchema = z
  .array(userTagSchema)
  .max(20, 'Too many tags')
  .transform(tags => [...new Set(tags)]);
const subscriptionSchema = z.object({
  // That the priceId is a known plan is checked server-side: b4m-core cannot see the plan catalog.
  priceId: z.string().trim().min(1, 'Plan is required'),
  durationMonths: z
    .number()
    .int('Duration must be a whole number of months')
    .min(1, 'Duration must be at least 1 month')
    .max(12, 'Duration cannot exceed 12 months'),
});
const labelSchema = z.string().trim().max(120);
const notesSchema = z.string().trim().max(2000);

/**
 * Optional org to auto-add verified signups to. A 24-char hex ObjectId, or `null` to
 * clear the association. Shape only - that the org EXISTS is checked server-side (the
 * admin route fetches it) since Zod can't reach the DB.
 */
const organizationIdSchema = z
  .string()
  .trim()
  .regex(/^[a-f0-9]{24}$/i, 'Organization id must be a 24-character hex id')
  .nullable();

/**
 * Create payload for a partner signup rule. `enabled` defaults to true so a
 * newly-created rule is live immediately (the common case); an admin toggles
 * it off explicitly to stage a rule.
 */
export const createPartnerSignupRuleSchema = z.object({
  domain: domainSchema,
  entitlements: entitlementKeysSchema,
  signupCredits: signupCreditsSchema,
  grantPackageId: grantPackageIdSchema.optional(),
  organizationId: organizationIdSchema.optional(),
  tags: tagsSchema.optional(),
  subscription: subscriptionSchema.nullable().optional(),
  enabled: z.boolean().default(true),
  label: labelSchema.optional(),
  notes: notesSchema.optional(),
});

/**
 * Update payload - every field optional and NO defaults: an omitted field must be a
 * true no-op (a PUT changing only credits must never silently flip `enabled`). `.strict()`
 * rejects unknown keys, which also enforces that `domain` is immutable (it's the lookup key).
 */
export const updatePartnerSignupRuleSchema = z
  .object({
    entitlements: entitlementKeysSchema.optional(),
    signupCredits: signupCreditsSchema.optional(),
    // `null` unlinks the package so the rule's own signupCredits apply again.
    grantPackageId: grantPackageIdSchema.optional(),
    organizationId: organizationIdSchema.optional(),
    tags: tagsSchema.optional(),
    // `null` clears the subscription; omitting the field leaves it untouched.
    subscription: subscriptionSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    label: labelSchema.optional(),
    notes: notesSchema.optional(),
  })
  .strict();

export type CreatePartnerSignupRuleInput = z.infer<typeof createPartnerSignupRuleSchema>;
export type UpdatePartnerSignupRuleInput = z.infer<typeof updatePartnerSignupRuleSchema>;

/**
 * Rule fields that give a matched account credits, a product, a plan, a package or an org seat. A rule that sets
 * any of them can be saved only by a full admin; an identity:manage delegate can save a rule without them. Tags are
 * checked on the server (apps/client/server/entitlements/assertPartnerRuleWritable.ts).
 * The admin routes (apps/client/pages/api/admin/partner-signup-rules) and the rule form both read this list.
 */
export const PARTNER_RULE_FULL_ADMIN_FIELDS = [
  'entitlements',
  'signupCredits',
  'subscription',
  'grantPackageId',
  'organizationId',
] as const;
export type PartnerRuleFullAdminField = (typeof PARTNER_RULE_FULL_ADMIN_FIELDS)[number];

export const PARTNER_RULE_FULL_ADMIN_FIELD_LABELS: Readonly<Record<PartnerRuleFullAdminField, string>> = {
  entitlements: 'entitlements',
  signupCredits: 'signup credits',
  subscription: 'a subscription',
  grantPackageId: 'a grant package',
  organizationId: 'an organization',
};

type PartnerRuleGrantShape = {
  entitlements?: readonly string[] | null;
  signupCredits?: number | null;
  subscription?: unknown;
  grantPackageId?: string | null;
  organizationId?: string | null;
};

/** The full-admin fields a rule sets; zero credits and an empty entitlement list count as unset. */
export function partnerRuleFullAdminFields(rule: PartnerRuleGrantShape): PartnerRuleFullAdminField[] {
  return PARTNER_RULE_FULL_ADMIN_FIELDS.filter(field => {
    if (field === 'signupCredits') return (rule.signupCredits ?? 0) > 0;
    if (field === 'entitlements') return (rule.entitlements ?? []).length > 0;
    return rule[field] != null;
  });
}

/** Why a non-full-admin cannot save this rule, or null when they can. */
export function partnerRuleFullAdminReason(rule: PartnerRuleGrantShape): string | null {
  const fields = partnerRuleFullAdminFields(rule);
  if (fields.length === 0) return null;
  const granted = fields.map(field => PARTNER_RULE_FULL_ADMIN_FIELD_LABELS[field]).join(', ');
  return `Only full administrators can save a partner signup rule that grants ${granted}`;
}
