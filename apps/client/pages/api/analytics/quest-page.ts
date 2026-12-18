import { baseApi } from '@server/middlewares/baseApi';
import { forwardQuestPage } from '@server/analytics/questFeature';
import { MAX_LANDING_PATH } from '@server/analytics/visitLanding';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { Request } from 'express';

/**
 * POST /api/analytics/quest-page - a page a Rounds player opened, for their quest cards
 * (app/hooks/useQuestPageVisits.ts). The browser posts it only for a player, and this forwards it to
 * Overwatch as `quest_feature_used` named after the page (forwardQuestPage), for a player only.
 *
 * Authenticated, unlike the page beacons (page.ts, visit.ts): a card is matched to the person who
 * opened the page, and those beacons are anonymous by design, so they are left exactly as they are.
 * A browser session's JWT only (`jwtOnly`): a page is opened by a person, never a key, so an API key
 * is refused before the key chain runs, and the Rounds gate refuses one again.
 *
 * Not gated on analytics consent, as the log-event route's forward isn't: these events exist only for
 * Rounds, a game staff join by linking their account, they carry the account's pseudonym, never its
 * id, and they are marked internal, so they never count as use of the product.
 *
 * The body is `{ path }`, a string of at most the beacons' path cap. Anything else is the client's
 * error (400). Every other answer is 204, a non-player's and a failed forward's included, so the
 * answer never says whether the user plays Rounds or whether an event went out.
 */

/** The request body. */
type QuestPageBody = { path?: unknown };

// Posted at most once per page area per tab every ten minutes, and only by players, so this route
// is not near the shared default write budget; like log-event, it stays out of it.
const handler = baseApi({
  auth: 'jwtOnly',
  defaultWriteRateLimit: false,
  recordsActivity: false,
  maxBodySize: 1024,
}).post(async (req: Request<{}, unknown, QuestPageBody>, res) => {
  const path = req.body?.path;
  if (typeof path !== 'string' || path === '' || path.length > MAX_LANDING_PATH) {
    throw new BadRequestError(`path must be a string of 1 to ${MAX_LANDING_PATH} characters`);
  }

  // Rounds players only, and it never throws (questFeature.ts).
  await forwardQuestPage(req, path);

  return res.status(204).send();
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
