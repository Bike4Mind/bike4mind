import crypto from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import { z } from 'zod';
import { CLIENT_SURFACES, resolveClientSurface, type ClientSurface } from '@bike4mind/common';
import { claimFeatureUsed } from '@bike4mind/database/models/analytics/FeatureUsedClaimModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import type { Logger } from '@bike4mind/observability';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';
import { emitProductEvent, HOST_PRODUCT_ID, isAnalyticsConfigured } from './emitActiveEvent';
import { laneMetadata, type LaneAccount } from './lane';
import { pseudonymizeUserId } from './pseudonymize';
import { stableEventId } from './signupEvents';

// docs-site/docs/security/telemetry-data-classification.md describes this event and must stay in sync.

export const FEATURE_USED_EVENT = 'feature_used';

export const FEATURE_USED_FEATURES = [
  'quest_master_session',
  'chat',
  'voice',
  'deep_research',
  'image_generation',
  'image_edit',
  'video_generation',
  'music_generation',
  'sound_effects',
  'text_to_speech',
  'artifact_published',
  'project_created',
  'project_shared',
  'data_lake_created',
  'data_lake_queried',
  'agent_created',
  'agent_execution',
  'deep_agent_run',
  'skill_installed',
  'skill_used',
  'function_run',
  'space_created',
  'space_joined',
  'hearth_message',
  'arena_comparison',
  'api_request',
  'desktop_download',
] as const;

export type FeatureUsedFeature = (typeof FEATURE_USED_FEATURES)[number];

const DOWNLOAD_PLATFORMS = ['mac', 'windows', 'linux'] as const;
type DownloadPlatform = (typeof DOWNLOAD_PLATFORMS)[number];

/** Counted on every occurrence; every other feature counts once per user, client and UTC day. */
const EVERY_OCCURRENCE: ReadonlySet<FeatureUsedFeature> = new Set(['quest_master_session', 'desktop_download']);

const METADATA_FIELDS = {
  feature: z.enum(FEATURE_USED_FEATURES),
  client: z.enum(CLIENT_SURFACES),
  platform: z.enum(DOWNLOAD_PLATFORMS),
} as const;

/** The most event ids remembered per process; past it the oldest falls back to the durable claim. */
export const FEATURE_USED_SEEN_MAX = 10_000;
const seen = new Set<string>();

/** Test-only: forget what this process has sent. */
export function __resetFeatureUsedSeen(): void {
  seen.clear();
}

function markSeen(eventId: string): boolean {
  if (seen.has(eventId)) return false;
  if (seen.size >= FEATURE_USED_SEEN_MAX) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(eventId);
  return true;
}

interface FeatureUsedInput {
  feature: FeatureUsedFeature;
  /** Omitted only for a signed-out desktop_download. */
  userId?: string;
  /** Omit when genuinely unknown. */
  client?: ClientSurface;
  /** Identifies one use of a feature that counts every time; without it a repeat counts again. */
  occurrenceId?: string;
  /** desktop_download only. */
  platform?: DownloadPlatform;
  /** The Overwatch visit id, when known. */
  sessionId?: string;
}

type FeatureUsedAccount = NonNullable<LaneAccount> & { isSystem?: boolean | null };

function featureEventId({ feature, client, occurrenceId }: FeatureUsedInput, pseudonym: string): string {
  const scope = EVERY_OCCURRENCE.has(feature)
    ? ['occurrence', occurrenceId ?? crypto.randomUUID()]
    : ['day', client ?? '', new Date().toISOString().slice(0, 10)];
  return stableEventId(FEATURE_USED_EVENT, HOST_PRODUCT_ID, feature, pseudonym, ...scope);
}

function warnNotRecorded(logger: Logger, feature: FeatureUsedFeature, error: unknown): void {
  logger.warn('[feature-used] failed to record a feature use', { feature, error });
}

/** Sends the event unless it was already sent. `loadAccount` runs only once the in-process check passes. */
async function sendFeatureUsed(
  input: FeatureUsedInput,
  loadAccount: (userId: string) => Promise<FeatureUsedAccount | null>,
  logger: Logger
): Promise<void> {
  const { feature, userId, client, platform, sessionId } = input;
  let eventId: string | undefined;
  try {
    if (!isAnalyticsConfigured()) return;
    if (!userId && feature !== 'desktop_download') return;

    eventId = featureEventId(input, userId ? pseudonymizeUserId(userId) : '');
    if (!markSeen(eventId)) return;

    const account = userId ? await loadAccount(userId) : undefined;
    if (account === null || account?.isSystem === true) return;

    try {
      if (!(await claimFeatureUsed(eventId))) return;
    } catch (error) {
      // Still sent: the in-process check limits repeats and the receiver keeps one event per eventId.
      logger.warn('[feature-used] claim failed; sending without it', { feature, error });
    }

    await emitProductEvent({
      productId: HOST_PRODUCT_ID,
      event: FEATURE_USED_EVENT,
      eventId,
      ...(userId && { userId }),
      ...(sessionId && { sessionId }),
      metadata: {
        feature,
        ...(client && { client }),
        ...(platform && feature === 'desktop_download' && { platform }),
        ...laneMetadata(account),
      },
      metadataFields: METADATA_FIELDS,
    });
  } catch (error) {
    // Forgotten so the next use can try again.
    if (eventId) seen.delete(eventId);
    warnNotRecorded(logger, feature, error);
  }
}

/**
 * Records that a user used a feature, for code that has no request (queue workers, services). Reads the
 * account for its lane marks; system users are skipped. Never throws.
 */
export async function recordFeatureUsed(input: FeatureUsedInput, logger: Logger): Promise<void> {
  await sendFeatureUsed(
    input,
    userId => User.findById(userId, { isSystem: 1, isSynthetic: 1, isInternal: 1, isAdmin: 1 }).lean(),
    logger
  );
}

/**
 * The parts of an Express request this reads. Structural because the app's Request fields are declared in
 * apps/client/global.d.ts, which this package does not see.
 */
export interface FeatureUsedRequest {
  user?: FeatureUsedAccount & { id: string; impersonatedBy?: string; oauthGrant?: unknown };
  headers: IncomingHttpHeaders;
  logger: Logger;
  apiKeyInfo?: unknown;
}

/**
 * Records that the request's user used a feature, attributed to the client the request came from.
 * Impersonated and system sessions are skipped. Never throws.
 */
export async function recordRequestFeatureUsed(
  req: FeatureUsedRequest,
  feature: FeatureUsedFeature,
  options: Pick<FeatureUsedInput, 'occurrenceId' | 'platform' | 'sessionId'> = {}
): Promise<void> {
  try {
    const { user } = req;
    if (user?.isSystem === true || user?.impersonatedBy) return;
    const { surface } = resolveClientSurface(req.headers as Record<string, string | undefined>, {
      delegatedCredential: !!req.apiKeyInfo || !!user?.oauthGrant,
    });
    await sendFeatureUsed(
      { ...options, feature, userId: user?.id, client: surface },
      // An API key can withhold the admin role from req.user; the lane mark follows the stored one.
      async () =>
        user ? { isSynthetic: user.isSynthetic, isInternal: user.isInternal, isAdmin: persistedIsAdmin(user) } : null,
      req.logger
    );
  } catch (error) {
    warnNotRecorded(req.logger, feature, error);
  }
}
