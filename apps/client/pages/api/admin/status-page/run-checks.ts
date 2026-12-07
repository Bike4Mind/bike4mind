import { TooManyRequestsError } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { runChecksNow } from '@server/admin/statusPage/reads';
import { adminApi } from '@server/middlewares/adminApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Runs the status probes once and publishes, on stages where no cron ticks. Waits for the run. */
const handler = adminApi({
  auth: 'jwtOnly',
  maxBodySize: 64 * 1024,
  adminPermissions: { POST: 'status:manage' },
})
  .use(csrfProtection())
  .use(rateLimit({ limit: 3, windowMs: 60_000, bucket: 'admin-status-run-checks' }))
  .post(async (req, res) => {
    try {
      return res.json(await runChecksNow(req));
    } catch (error) {
      const retryAfter = error instanceof TooManyRequestsError ? error.additionalInfo?.retryAfterSeconds : undefined;
      if (typeof retryAfter === 'number') res.setHeader('Retry-After', String(retryAfter));
      throw error;
    }
  });

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '64kb' } } };
export default handler;
