import { requireEnv } from '@bike4mind/common';
import { emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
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
 * has reached a real recipient, rendered from the snapshot its first real run froze (emailJobOrchestrator).
 * Every miss (bad token, unknown token, no snapshot, nothing delivered) is the same 404.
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
      // Test and staff-only runs never write the snapshot. A campaign counts as sent once one email of it to
      // someone outside staff left for the transport; its status alone cannot say so (a reusable campaign is
      // SENDING while recipients already read it, and a completed run may have delivered nothing). Staff-only
      // deliveries do not count: a real run that delivered nothing still froze the snapshot. Attempts from
      // before the staff marker read as non-staff, which is safe: a snapshot comes only from a real run, and
      // the send safeguard refuses any run once an earlier one, staff-only included, has delivered.
      if (!job?.webVersionSnapshot) return notFound();
      if (!(await emailSendAttemptRepository.hasDeliveredToPublicRecipients(job.id))) return notFound();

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
