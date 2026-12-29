import * as z from 'zod';
import type { IUserApiKeyDocument } from '../types/entities/UserApiKeyTypes';
import { passthroughShape } from './responseShape';
import { adminApiKeyAccessSchema, adminApiKeyRequestCountsSchema } from './adminUserCredits';

/**
 * Fields of an API key never sent to a client: the legacy bcrypt hash, the SHA-256 digest of the
 * raw key, the callback signing secret, and the admin-set moderation exception (its reason and
 * acting admin are not the key owner's to read), and the expiry reminder's cron marker (bookkeeping, not a
 * property of the key). UserApiKeyModel's toJSON transform also drops them (keep the two lists in
 * sync); this keeps them out if a read path skips serialization.
 */
export const USER_API_KEY_WITHHELD_FIELDS = [
  'keyHash',
  'keyDigest',
  'callbackSigningSecret',
  'moderationException',
  'expiryReminderSentAt',
] as const;

// Held to IUserApiKeyDocument: a new field fails the build here until it is classified.
const USER_API_KEY_RESPONSE_FIELDS = {
  id: true,
  userId: true,
  name: true,
  keyPrefix: true,
  scopes: true,
  status: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  revokedBy: true,
  revokedReason: true,
  revokedBatchId: true,
  callbackSigningSecretCreatedAt: true,
  rateLimit: true,
  usage: true,
  metadata: true,
  productId: true,
  productName: true,
  billingOwnerType: true,
  organizationId: true,
  agentId: true,
  allowedOrigins: true,
  identifiedClientIds: true,
  identifiedOnly: true,
  dataSources: true,
  preauthorizedLakeIds: true,
  orgOwned: true,
  explicitScopeOnly: true,
  exposureCeiling: true,
  branding: true,
  spendCap: true,
  monthlySpendCap: true,
  ownerHasWhitelabel: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Record<Exclude<keyof IUserApiKeyDocument, (typeof USER_API_KEY_WITHHELD_FIELDS)[number]>, true>;

/** An API key as the admin routes return it: everything but the secret material. */
export const userApiKeyResponseSchema = z.object(passthroughShape(USER_API_KEY_RESPONSE_FIELDS));

/**
 * A key's live minute/day rate-limit counters. The single source for the server's
 * `RateLimitUsage` and the admin client's response type, so a new field cannot be stripped here
 * while the producer and the UI both expect it.
 */
export const apiKeyRateLimitUsageSchema = z.object({
  minute: z.number(),
  day: z.number(),
  /** Epoch seconds when the current minute window ends; undefined when no window is open (count 0). */
  minuteResetAt: z.number().optional(),
  /** Epoch seconds when the current day window ends; undefined when no window is open (count 0). */
  dayResetAt: z.number().optional(),
});

export type ApiKeyRateLimitUsage = z.infer<typeof apiKeyRateLimitUsageSchema>;

/** The admin-visible part of a key's moderation exception; the acting admin id stays server-side. */
export const adminApiKeyModerationExceptionSchema = z.object({
  categories: z.array(z.string()),
  reason: z.string(),
  setAt: z.coerce.date(),
});

export type AdminApiKeyModerationException = z.infer<typeof adminApiKeyModerationExceptionSchema>;

/** GET /api/admin/users/[userId]/user-api-keys */
export const adminUserApiKeysResponseSchema = z.object({
  apiKeys: z.array(userApiKeyResponseSchema),
  liveUsage: z.record(z.string(), apiKeyRateLimitUsageSchema),
  /** Requests per key from the usage log (90-day TTL), keyed by key id; absent keys made none. */
  requests: z.record(z.string(), adminApiKeyRequestCountsSchema),
  access: adminApiKeyAccessSchema,
  /** Keys with a moderation exception, keyed by key id; absent keys have none. */
  moderationExceptions: z.record(z.string(), adminApiKeyModerationExceptionSchema),
});
