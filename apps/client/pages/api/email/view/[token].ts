import { requireEnv } from '@bike4mind/common';
import { emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import {
  WEB_VERSION_TOKEN_PATTERN,
  webVersionDocument,
  webVersionNotFoundDocument,
  webVersionPageHeaders,
} from '@bike4mind/server-utils/email/campaignWebVersion';
import { renderCampaignWebVersion } from '@bike4mind/server-utils/email/renderCampaign';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';

/**
 * GET /email/view/<token> (rewritten here in next.config): the public web version of a campaign once it
 * has a confirmed successful transport result for an outside recipient. Shows that run's frozen inputs.
 * Every miss, including an unbound legacy snapshot, is the same 404.
 */
const handler = baseApi({ auth: false })
  .use(rateLimit({ limit: 60, windowMs: 60 * 1000, bucket: 'GET /email/view' }))
  .get(
    asyncHandler<{}, unknown, unknown, { token?: string | string[] }>(async (req, res) => {
      for (const [name, value] of Object.entries(webVersionPageHeaders)) res.setHeader(name, value);
      const notFound = () => res.status(404).send(webVersionNotFoundDocument);

      const { token } = req.query;
      if (typeof token !== 'string' || !WEB_VERSION_TOKEN_PATTERN.test(token)) return notFound();

      const job = await emailJobRepository.findByWebVersionToken(token);
      // A snapshot becomes public only when a transport success from its own run finalized it.
      if (!job?.webVersionSnapshot || !job.webVersionDeliveredAttemptId) return notFound();

      const rendered = renderCampaignWebVersion({
        snapshot: job.webVersionSnapshot,
        webVersionToken: job.webVersionToken,
        baseUrl: requireEnv('APP_URL', process.env.APP_URL),
      });
      return res.status(200).send(webVersionDocument(rendered.html, rendered.subject));
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
