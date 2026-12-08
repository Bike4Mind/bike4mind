import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { createRequestCompletionMeter } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { withRequestCompletionQuota } from '@server/utils/withRequestCompletionQuota';
import { improveQuery, suggestSites } from '@server/dataLakes/researchAssist';
import {
  HTTPError,
  InternalServerError,
  RESEARCH_CONFIG_QUERY_MAX_CHARS,
  RESEARCH_DOMAIN_LIST_MAX,
  isTerminalCreditRefusal,
} from '@bike4mind/common';

const HOUR_MS = 60 * 60 * 1000;
const RESEARCH_ASSIST_PER_HOUR = 20;
const NAME_MAX = 200;
const DESCRIPTION_MAX = 2000;
const HOST_MAX = 253;

const lakeFields = {
  name: z.string().max(NAME_MAX),
  description: z.string().max(DESCRIPTION_MAX).optional(),
  query: z.string().max(RESEARCH_CONFIG_QUERY_MAX_CHARS),
};

const hostList = z.array(z.string().max(HOST_MAX)).max(RESEARCH_DOMAIN_LIST_MAX);

const bodySchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('improve-query'), ...lakeFields, query: lakeFields.query.min(1) }),
  z.object({
    op: z.literal('suggest-sites'),
    ...lakeFields,
    lists: z.object({ trusted: hostList, review: hostList, blocked: hostList }),
  }),
]);

/** POST /api/data-lakes/research-assist - AI help for the research query and site lists, billed to the caller's credits. */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .use(rateLimit({ limit: RESEARCH_ASSIST_PER_HOUR, windowMs: HOUR_MS, bucket: 'data-lakes-research-assist' }))
  .post(
    withRequestCompletionQuota(async (req, res) => {
      await assertOutboundActionAllowed(req.user, req);
      assertAiAccessAllowed(req.user);
      const body = bodySchema.parse(req.body);
      const meter = createRequestCompletionMeter(req, 'research assist', { systemModel: true });
      const input = { name: body.name, description: body.description, query: body.query };
      try {
        if (body.op === 'improve-query') {
          const result = await improveQuery(req.user!.id, input, req.logger, meter);
          return res.json(result);
        }
        const sites = await suggestSites(req.user!.id, { ...input, lists: body.lists }, req.logger, meter);
        return res.json({ sites });
      } catch (error) {
        if (!isTerminalCreditRefusal(error)) req.logger.error('Research assist failed:', error);
        if (error instanceof HTTPError) throw error;
        throw new InternalServerError('Research assist is unavailable. Try again later.');
      }
    })
  );

export default handler;
