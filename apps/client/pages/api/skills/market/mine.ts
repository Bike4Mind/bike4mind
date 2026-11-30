// apps/client/pages/api/skills/market/mine.ts
import { baseApi } from '@client/server/middlewares/baseApi';
import { adminAudienceIdsFor, serializeListing } from '@bike4mind/server-utils/skillMarket/market';
import { listMaintainedListings, listMyListings } from '@server/skillMarket/author';
import { openProposalCounts } from '@server/skillMarket/proposals';

/**
 * GET /api/skills/market/mine - the caller's listings with their recent versions, findings and review
 * notes and open proposal count, plus `maintaining`: Organization and Space listings they administer but did not write.
 */
const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const userId = req.user!.id;
  const [{ listings }, maintained] = await Promise.all([
    listMyListings(userId, { limit: 100 }),
    adminAudienceIdsFor(userId).then(audience => listMaintainedListings(userId, audience, 100)),
  ]);
  const proposalCounts = await openProposalCounts(
    [...listings, ...maintained].map(({ listing }) => String(listing.id))
  );
  const render = ({ listing, versions }: (typeof listings)[number]) => ({
    ...serializeListing(listing, { privileged: true }),
    versions,
    openProposals: proposalCounts.get(String(listing.id)) ?? 0,
  });
  res.json({ data: listings.map(render), maintaining: maintained.map(render) });
});

export default handler;
