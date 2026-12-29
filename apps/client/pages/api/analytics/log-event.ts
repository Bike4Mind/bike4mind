import {
  CreditPurchaseEvents,
  EXPLORE_CLIENT_EVENT_METADATA,
  ExploreEvents,
  FirstRunEvents,
  MfaEnrollmentEvents,
  OrganizationEvents,
  isExploreClientEvent,
} from '@bike4mind/common';
import { AnalyticsEventPayloads, isAnalyticsEvent } from '@bike4mind/server-utils/types/analytics/index';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { baseApi } from '@server/middlewares/baseApi';
import { forwardQuestFeature } from '@server/analytics/questFeature';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { Request } from 'express';

// Server-authoritative payment, first-answer, MFA, organization, Explore listing and Explore suggestion answer records cannot be written by clients.
const SERVER_ONLY_EVENTS: ReadonlySet<string> = new Set([
  CreditPurchaseEvents.CHECKOUT_STARTED,
  CreditPurchaseEvents.CREDITS_GRANTED,
  CreditPurchaseEvents.CREDITS_ALREADY_GRANTED,
  FirstRunEvents.FIRST_ANSWER_CREDITS,
  FirstRunEvents.POLICIES_SHOWN,
  ...Object.values(MfaEnrollmentEvents),
  ...Object.values(OrganizationEvents),
  ExploreEvents.EXPLORE_LISTING_CHANGED,
  ExploreEvents.EXPLORE_SUGGESTION_ANSWERED,
]);

/** Explore events keep only their listed fields, so typed search text can never reach the log. */
function clientEventFields(body: Record<string, unknown>, type: string): Record<string, unknown> {
  if (!isExploreClientEvent(type)) return body;
  const metadata = EXPLORE_CLIENT_EVENT_METADATA[type].safeParse(body.metadata);
  if (!metadata.success) throw new BadRequestError('Invalid Explore event metadata');
  return { type, metadata: metadata.data };
}

// Every tracked UI action posts here unbatched, so it would dominate the shared default write budget.
const handler = baseApi({ defaultWriteRateLimit: false, recordsActivity: false }).post(
  async (req: Request<{}, unknown, Omit<AnalyticsEventPayloads, 'userId'>>, res) => {
    // A client can be newer than the server it talks to (a desktop build ahead of the deploy that
    // registers its event), so an unknown type is the client's error, not a 500.
    if (!isAnalyticsEvent(req.body?.type)) {
      throw new BadRequestError('Unknown analytics event type');
    }
    if (SERVER_ONLY_EVENTS.has(req.body.type)) {
      throw new ForbiddenError('This event can only be recorded by the server');
    }

    const body = { ...clientEventFields(req.body, req.body.type), userId: req.user?.id } as AnalyticsEventPayloads;

    await logEvent(body, { ability: req.ability });
    // Only once the event is recorded, so a type the log refuses is never forwarded. Rounds players
    // only, and it never throws (questFeature.ts).
    await forwardQuestFeature(req, body.type);

    return res.status(204).send();
  }
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
