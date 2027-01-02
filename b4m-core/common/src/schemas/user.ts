import * as z from 'zod';
import type { IUserDocument } from '../types/entities/UserTypes';
import type { USER_SECRET_FIELDS } from '../serializers/toSafeUser';
import { passthroughField, passthroughShape } from './responseShape';
import { PAYMENT_UNLOCK_REASONS, SIGNUP_GRANT_UNLOCK_REASONS } from '../signupGrant';

export const VALID_USER_TAGS = [
  '',
  'TFG',
  'tfg',
  'Developer',
  'Bike4Mind',
  'Dev',
  'dev',
  'Analyst',
  'analyst',
  'Analysts',
  'analysts',
  'developer',
  'Developers',
  'developers',
  'Customer',
  'customer',
  'Customers',
  'customers',
  'Customer (GenAI)',
  'sharing',
  'Opti',
  'opti',
] as const;
export const UserTagSchema = z.enum(VALID_USER_TAGS);

/**
 * The subset of VALID_USER_TAGS that grant developer status - the single source of
 * truth for "is this a developer tag". Consumed by the client route guard
 * (`userIsDeveloper`) AND by product-surface server access guards, so the UI grant
 * and the API grant can never drift (a stale duplicate caused a fail-open where an
 * uppercase casing granted the API but not the route). Matched case-sensitively
 * against the assignable casings enumerated above - no case-folding, so only tags a
 * user can actually be assigned (per VALID_USER_TAGS) ever qualify.
 */
export const DEVELOPER_USER_TAGS = ['Developer', 'Dev', 'dev', 'developer', 'Developers', 'developers'] as const;

/** True if any of the user's tags grants developer status (case-sensitive; mirrors the route guard exactly). */
export function hasDeveloperUserTag(tags: readonly string[] | null | undefined): boolean {
  const developerTags: readonly string[] = DEVELOPER_USER_TAGS;
  return (tags ?? []).some(tag => developerTags.includes(tag));
}

/** Admins and developer-tagged users are never held to the free-tier gates (model allowlist, paid-only Studio surfaces). */
export function isFreeTierExempt(user: { isAdmin?: boolean | null; tags?: readonly string[] | null }): boolean {
  return Boolean(user.isAdmin) || hasDeveloperUserTag(user.tags);
}

/**
 * True if any of the user's tags grants Tavern access. Matched case-insensitively
 * against 'tavern' to mirror the sidebar nav gate (`SidenavNav`) exactly.
 */
export function hasTavernUserTag(tags: readonly string[] | null | undefined): boolean {
  return (tags ?? []).some(tag => tag.toLowerCase() === 'tavern');
}

/**
 * True if the user may access the Tavern HUD surface: admins, developers, or
 * holders of the 'tavern' tag. The single source of truth for "can this user reach the Tavern",
 * consumed by BOTH the client route/tab guard AND the server-side API guards
 * (`ensureTavernAccess`), so the UI grant and the API grant can never drift -
 * the same fail-open class that motivated `hasDeveloperUserTag`.
 */
export function canAccessTavern(
  user: { isAdmin?: boolean | null; tags?: readonly string[] | null } | null | undefined
): boolean {
  if (!user) return false;
  return !!user.isAdmin || hasDeveloperUserTag(user.tags) || hasTavernUserTag(user.tags);
}

export enum AuthStrategy {
  Google = 'google',
  Facebook = 'facebook',
  Github = 'github',
  Apple = 'apple',
  Okta = 'okta',
  SAML = 'saml',
}

/**
 * Response-boundary schemas for the User entity (RFC #483). These are the single
 * source of truth for the SHAPE of a user in an API response: `respond()`
 * (apps/client/server/utils/respond.ts) runs `.parse()` before `res.json`, so any
 * field not listed here is stripped -- accidental over-exposure becomes structurally
 * impossible, not review-dependent -- and a shape/type mismatch fails loud.
 *
 * These validate the PRE-serialization object (what a handler hands to `res.json`),
 * so `Date` fields are `z.date()`; `res.json` performs the Date -> ISO-string
 * conversion afterwards. The inferred types are the server-side truth; a client
 * consuming the JSON receives those Dates as strings.
 *
 * Keep these in lockstep with the serializers in
 * b4m-core/common/src/serializers/toSafeUser.ts, which produce the objects these parse.
 */

/**
 * Mirrors `toSafeUser()`'s allowlist output. The scope-conditional fields
 * (`email` for self/same-org, `isBanned` for same-org) are optional so this one
 * schema validates all three `SafeUserScope`s.
 */
export const safeUserResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string(),
  photoUrl: z.string().nullable(),
  isOnline: z.boolean().optional(),
  lastActiveAt: z.date().optional(),
  email: z.string().nullable().optional(),
  isBanned: z.boolean().optional(),
});
export type SafeUser = z.infer<typeof safeUserResponseSchema>;

/** Array form for `toSafeUsers()` list endpoints (org members, pending users). */
export const safeUsersResponseSchema = z.array(safeUserResponseSchema);

/**
 * The org roster: a safe user plus the custom role they hold, by name, so every member can read it. Who holds
 * a custom role is otherwise withheld from plain members (ORGANIZATION_CUSTOM_ROLE_DETAIL_FIELDS).
 */
export const organizationRosterResponseSchema = z.array(
  safeUserResponseSchema.extend({ customRole: z.object({ id: z.string(), name: z.string() }).nullable() })
);
export type OrganizationRosterUser = z.infer<typeof organizationRosterResponseSchema>[number];

/**
 * Mirrors `toPublicProfile()` (pages/api/users/[id]/index.ts): identity is visible
 * to authenticated users; workspace colleagues also see profile and presence details.
 * Deliberately excludes email, isAdmin, financial data, tokens, security questions, and admin notes.
 */
export const publicUserProfileResponseSchema = z.object({
  id: z.string(),
  username: z.string(),
  name: z.string(),
  photoUrl: z.string().nullable(),
  level: z.string().optional(),
  role: z.string().nullable().optional(),
  team: z.string().nullable().optional(),
  lastActiveAt: z.date().optional(),
  isOnline: z.boolean().optional(),
});
export type PublicUserProfile = z.infer<typeof publicUserProfileResponseSchema>;

/**
 * Mirrors `redactUserSecretsForSelf()`: the caller's OWN full profile, returned by
 * the self-view endpoints (identify, the auth/session routes, users/[id] self and
 * update). Also used when an admin views or edits another user (users/[id] and update admin
 * branches, force-reset target, bulk-create rows), so do not tighten it as self-only.
 * Unlike the schemas above this is a broad profile, so it is assembled from
 * a key list that the compiler holds to `IUserDocument`: adding a field to IUser
 * fails the build here until it is classified, either as a passthrough below or as a
 * secret in USER_SECRET_FIELDS. A new field can therefore never leak by default. The
 * guard sees IUser only: a path added to the Mongoose UserSchema
 * (packages/database/src/models/auth/UserModel.ts) without an IUser entry is
 * stripped from every self-view, so declare it on IUser too.
 *
 * Passthrough values are `z.unknown()`: what this boundary enforces is WHICH keys
 * leave the server, not their types. These are long-lived Mongo documents, and a
 * legacy value failing a strict type here would 500 the app's boot call (identify).
 */
type SelfViewPassthroughField = Exclude<keyof IUserDocument, (typeof USER_SECRET_FIELDS)[number]>;

/** The fields a self-view copies as-is. `redactUserSecretsForSelf` builds its output from this list too. */
export const SELF_VIEW_PASSTHROUGH_FIELDS = {
  id: true,
  createdAt: true,
  updatedAt: true,
  username: true,
  name: true,
  email: true,
  previousEmails: true,
  hasUsablePassword: true,
  groups: true,
  isAdmin: true,
  adminPermissions: true,
  adminRoleIds: true,
  roleAdminPermissions: true,
  storageLimit: true,
  storageLimitOverride: true,
  planStorageLimit: true,
  currentStorageSize: true,
  tags: true,
  pendingCreditGrant: true,
  firstLandingPath: true,
  signupGrant: true,
  signupGrantHeldReason: true,
  signupGrantHeldAt: true,
  level: true,
  isBanned: true,
  isModerated: true,
  moderation: true,
  disputePending: true,
  isSystem: true,
  serviceAccountOrganizationId: true,
  serviceAccountRetiredAt: true,
  subscribedUntil: true,
  photoUrl: true,
  systemFiles: true,
  lastNotebookId: true,
  counters: true,
  team: true,
  role: true,
  phone: true,
  preferredLanguage: true,
  preferredContact: true,
  tshirtSize: true,
  geoLocation: true,
  tokenVersion: true,
  roleAssignmentVersion: true,
  forcePasswordChangeRequired: true,
  aupAcceptedVersion: true,
  aupAcceptedAt: true,
  ageAttestedAdult: true,
  checkoutTermsAcceptedVersion: true,
  checkoutTermsAcceptedAt: true,
  emailVerified: true,
  emailVerifiedAt: true,
  emailVerificationUsed: true,
  pendingEmail: true,
  pendingEmailUsed: true,
  numReferralsAvailable: true,
  regInvites: true,
  referredByUserId: true,
  referredViaLinkAt: true,
  referralCode: true,
  signupInvite: true,
  signupClientId: true,
  organizationId: true,
  lastActiveAt: true,
  isOnline: true,
  clientUsage: true,
  mementos: true,
  showCreditsUsed: true,
  platformEmailAddress: true,
  authorizedEmailAddresses: true,
  releasedPlatformEmailAddresses: true,
  preferredVoice: true,
  voiceOverrideId: true,
  preferredRealtimeVoice: true,
  assistantName: true,
  voiceSystemPromptOverride: true,
  preferredReasoningEffort: true,
  integrationRotation: true,
  preferences: true,
  lastCreditGrantAt: true,
  acquisition: true,
  isSynthetic: true,
  isInternal: true,
  accountSegment: true,
  isPersona: true,
  personaExpiresAt: true,
  mfaEnforcement: true,
  personaName: true,
  personaOwnerId: true,
  firstValueAt: true,
  currentCredits: true,
  lastCreditsPurchasedAt: true,
  apiKeyTrustApproved: true,
  newAccountSpendCapLifted: true,
  deletion: true,
  nextBriefAt: true,
  lastBriefStartedAt: true,
  busyBlocks: true,
  busyBlocksSyncedAt: true,
  nextBlockBriefAt: true,
  lastBlockBriefEnd: true,
  suspensionReasonCategory: true,
} as const satisfies Record<SelfViewPassthroughField, true>;

/** A redacted integration object: only the named non-secret subfields survive. */
function redactedSubdocument<K extends string>(fields: readonly K[]) {
  return z
    .object(passthroughShape(Object.fromEntries(fields.map(field => [field, true])) as Record<K, true>))
    .nullable()
    .optional();
}

// The subfield lists must stay in sync with the rebuild blocks in
// redactUserSecretsForSelf (b4m-core/common/src/serializers/toSafeUser.ts).
export const selfUserResponseSchema = z.object({
  ...passthroughShape(SELF_VIEW_PASSTHROUGH_FIELDS),
  signupGrant: z
    .object({
      stage: z.enum(['pending_email', 'signup', 'unlocked']),
      signupCredits: z.number().int().nonnegative(),
      unlockCredits: z.number().int().nonnegative(),
      creditsReleased: z.number().int().nonnegative(),
      nextCondition: z.enum(['email_verification', 'verification']).nullable(),
      unlockedBy: z.enum(SIGNUP_GRANT_UNLOCK_REASONS).optional(),
      unlockedOrgId: z.string().optional(),
      dripCredits: z.number().int().nonnegative().optional(),
      inviteBonusPaid: z.number().int().nonnegative().optional(),
      lastDripPeriod: z
        .string()
        .regex(/^preview:\d{1,4}:\d+$/)
        .optional(),
      lastDripDay: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      activity: z
        .object({
          day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          ms: z.number().nonnegative(),
          lastAt: z.coerce.date(),
          period: z
            .string()
            .regex(/^preview:\d{1,4}:\d+$/)
            .optional(),
        })
        .optional(),
      heldUnlock: z
        .object({ reason: z.enum(PAYMENT_UNLOCK_REASONS), heldAt: z.coerce.date(), releaseAt: z.coerce.date() })
        .optional(),
    })
    .optional(),
  // Not on IUserDocument, but toJSON() emits it and admin tables key rows by it.
  _id: passthroughField,
  mfa: redactedSubdocument(['totpEnabled', 'passkeyEnabled', 'setupAt', 'lastUsedAt']),
  googleDrive: redactedSubdocument(['expiresAt']),
  atlassianConnect: redactedSubdocument([
    'siteName',
    'resources',
    'status',
    'connectedAt',
    'selectedResourceId',
    'disconnectReason',
  ]),
  notionConnect: redactedSubdocument([
    'workspaceId',
    'workspaceName',
    'workspaceIcon',
    'status',
    'writeEnabled',
    'accessMode',
    'allowedPages',
    'excludedPageIds',
    'rootPageId',
    'connectedAt',
    'disconnectReason',
  ]),
  slackSettings: redactedSubdocument([
    'slackUserId',
    'slackTeamId',
    'defaultNotebookId',
    'autoCreateNotebook',
    'notebookNamePrefix',
    'defaultProjectId',
    'agentNotebookRouting',
    'keywordRouting',
    'customAgentId',
    'githubNotifications',
  ]),
  authProviders: z
    .array(z.object({ id: passthroughField, strategy: passthroughField }))
    .nullable()
    .optional(),
  blogIntegration: redactedSubdocument(['baseUrl', 'defaultAuthor', 'defaultTags', 'connectedAt']),
});
export type SelfUser = z.infer<typeof selfUserResponseSchema>;

/**
 * The self-view plus the opt-in fields of the profile endpoints (users/[id] and its
 * update), which return question text with blank answers and, for an admin viewer,
 * `keepAdminOnly: ['userNotes', 'signupMeta', 'signupGrantAssessment', 'throttle', 'riskSignals']`. The redactor still owns
 * the viewer gate; this only stops every OTHER self-view endpoint from being able to emit these at all.
 */
export const selfUserProfileResponseSchema = selfUserResponseSchema.extend({
  securityQuestions: z
    .array(z.object({ question: z.string(), answer: z.literal('') }))
    .nullable()
    .optional(),
  userNotes: passthroughField,
  signupMeta: passthroughField,
  signupGrantAssessment: passthroughField,
  throttle: passthroughField,
  riskSignals: passthroughField,
});
