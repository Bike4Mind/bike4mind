// apps/client/pages/api/skills/market/versions/[vid]/rescan.ts
import { baseApi } from '@client/server/middlewares/baseApi';
import { submitRateLimits } from '@bike4mind/server-utils/skillMarket/market';
import { rescanOwnVersion } from '@server/skillMarket/author';
import { requestExposureCeiling } from '@server/skills/exposureCeiling';

/** POST /api/skills/market/versions/[vid]/rescan - the author retries a scan that errored or stalled. */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(...submitRateLimits())
  .post(async (req, res) => {
    const credential = { exposureCeiling: requestExposureCeiling(req) };
    res.json({ version: await rescanOwnVersion(req.user!, String(req.query.vid), req.logger, credential) });
  });

export default handler;
