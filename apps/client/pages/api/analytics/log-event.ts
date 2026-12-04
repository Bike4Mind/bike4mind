import { CreditPurchaseEvents, FirstRunEvents, MfaEnrollmentEvents, OrganizationEvents } from '@bike4mind/common';
import { AnalyticsEventPayloads, isAnalyticsEvent } from '@bike4mind/server-utils/types/analytics/index';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { baseApi } from '@server/middlewares/baseApi';
import { forwardQuestFeature } from '@server/analytics/questFeature';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { Request } from 'express';

// Server-authoritative payment, first-answer, MFA and organization records cannot be written by clients.
const SERVER_ONLY_EVENTS: ReadonlySet<string> = new Set([
  CreditPurchaseEvents.CHECKOUT_STARTED,
  CreditPurchaseEvents.CREDITS_GRANTED,
  CreditPurchaseEvents.CREDITS_ALREADY_GRANTED,
  FirstRunEvents.FIRST_ANSWER_CREDITS,
  FirstRunEvents.POLICIES_SHOWN,
  ...Object.values(MfaEnrollmentEvents),
  ...Object.values(OrganizationEvents),
]);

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

    const body = { ...req.body, userId: req.user?.id } as AnalyticsEventPayloads;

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
