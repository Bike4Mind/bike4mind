import type { Request } from 'express';
import { z } from 'zod';
import { OVERWATCH_UNKNOWN_SESSION_ID } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { emitProductEvent, HOST_PRODUCT_ID } from '@bike4mind/server-utils/analytics/emitActiveEvent';
import { laneMetadata } from '@bike4mind/server-utils/analytics/lane';
import { pseudonymizeUserId } from '@bike4mind/server-utils/analytics/pseudonymize';
import { stableEventId } from '@bike4mind/server-utils/analytics/signupEvents';
import { GEAR_KEYS, type GearKey, type GearKind } from '@client/lib/gears/keys';
import { GEAR_PROMOTION_KEY_PATTERN } from '@client/lib/gears/promotion';
import { readVisitId } from './visitSession';

// The gear funnel, sent to Overwatch for every signed-in user:
//   gear_started   - the user pressed a gear's call to action (POST /api/gears/start)
//   gear_unlocked  - the gear's condition was first seen met (GET /api/gears/status)
//   gear_completed - the reward was claimed: paid, or queued for the reward budget (POST /api/gears/claim)
// `metadata.feature` is the gear key. A quest card checks that field, so a card can name any gear.
// docs-site/docs/security/telemetry-data-classification.md lists these events and must stay in sync.

type GearEvent = 'gear_started' | 'gear_unlocked' | 'gear_completed';

/** These replace the host vocabulary for the event, whose `feature` and `kind` take other values. */
const GEAR_METADATA_FIELDS = {
  feature: z.enum(GEAR_KEYS),
  kind: z.enum(['destination', 'skill']),
  credits: z.number().finite().nonnegative(),
  queued: z.literal(true),
  promotion: z.string().regex(GEAR_PROMOTION_KEY_PATTERN),
} as const;

type GearRequest = Pick<Request, 'user' | 'headers'>;

export interface GearCompletion {
  key: GearKey;
  kind: GearKind;
  /** Credits this claim paid now. Absent when all of it was queued. */
  credits?: number;
  /** Some of the claim waits for the reward budget. */
  queued?: boolean;
  /** The campaign bonus this claim paid or queued. */
  promotion?: string;
}

/**
 * One gear event for the request's user, under their pseudonym and the request's visit, so an
 * email or ad visit and the gear it led to join up. `occurrence` keys the eventId: the receiver
 * keeps one event per user, gear and occurrence, however often it is sent.
 *
 * Never throws; awaited by its callers so nothing runs on after the response, and bounded by the
 * emitter's own timeout.
 */
async function emitGearEvent(
  req: GearRequest,
  event: GearEvent,
  key: GearKey,
  occurrence: string,
  metadata: Record<string, string | number | boolean>
): Promise<void> {
  try {
    const user = req.user;
    if (!user) return;
    const userId = String(user.id);
    await emitProductEvent({
      productId: HOST_PRODUCT_ID,
      event,
      eventId: stableEventId(event, HOST_PRODUCT_ID, pseudonymizeUserId(userId), key, occurrence),
      userId,
      sessionId: readVisitId(req.headers.cookie) ?? OVERWATCH_UNKNOWN_SESSION_ID,
      metadata: { feature: key, ...metadata, ...laneMetadata(user) },
      metadataFields: GEAR_METADATA_FIELDS,
    });
  } catch (err) {
    Logger.warn('[b4m-analytics] gear event not sent', {
      event,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Once per user, gear and visit, or per UTC day when the request names no visit. */
export async function emitGearStarted(req: GearRequest, key: GearKey, kind: GearKind): Promise<void> {
  const occurrence = readVisitId(req.headers.cookie) ?? new Date().toISOString().slice(0, 10);
  await emitGearEvent(req, 'gear_started', key, occurrence, { kind });
}

/** Once per user and gear. */
export async function emitGearUnlocked(req: GearRequest, key: GearKey, kind: GearKind): Promise<void> {
  await emitGearEvent(req, 'gear_unlocked', key, 'unlock', { kind });
}

/** Once per claim: one for the gear's own reward, one for each campaign bonus (with the gear's reward when both paid). */
export async function emitGearCompleted(req: GearRequest, completion: GearCompletion): Promise<void> {
  const { key, kind, credits, queued, promotion } = completion;
  await emitGearEvent(req, 'gear_completed', key, promotion ? `promotion:${promotion}` : 'gear', {
    kind,
    ...(credits !== undefined && { credits }),
    ...(queued && { queued: true }),
    ...(promotion && { promotion }),
  });
}
