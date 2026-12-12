// apps/client/pages/api/skills/market/[id]/versions.ts
import { z } from 'zod';
import { baseApi } from '@client/server/middlewares/baseApi';
import { serializeListing, submitRateLimits } from '@bike4mind/server-utils/skillMarket/market';
import { submitNewVersion } from '@server/skillMarket/author';
import { requestExposureCeiling } from '@server/skills/exposureCeiling';

const bodySchema = z.object({
  tags: z.array(z.string()).optional(),
  /** A maintainer's imported copy to submit instead of the author's source skill. */
  fromSkillId: z.string().optional(),
  /** Confirms replacing a live or waiting version that someone else submitted. */
  overwrite: z.boolean().optional(),
});

/**
 * POST /api/skills/market/[id]/versions - submit a new version: the author's source skill, or a
 * maintainer's imported copy via `fromSkillId` (see `submitNewVersion`). v1 twin:
 * pages/api/v1/skills/market/listings/[id]/versions.ts.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(...submitRateLimits())
  .post(async (req, res) => {
    const input = bodySchema.parse(req.body ?? {});
    const { listing, version } = await submitNewVersion(req.user!, String(req.query.id), input, req.logger, {
      exposureCeiling: requestExposureCeiling(req),
    });
    res.status(201).json({ listing: serializeListing(listing, { privileged: true }), version });
  });

export default handler;
