import { z } from 'zod';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EMAIL_CAMPAIGNS_READ, NewsletterIssueSchema } from '@bike4mind/common';
import { attachNewsletterIssue, listNewsletterHistory } from '@server/email/newsletterHistory';
import { adminApi } from '@server/middlewares/adminApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

const AttachBodySchema = z
  .object({
    campaignId: z.string().min(1).max(64),
    issue: NewsletterIssueSchema.extend({ id: z.string().trim().min(1).max(300) }),
  })
  .strict();

/**
 * GET lists the newsletter issues that reached real recipients and when the last one went out (`since`), so a
 * new issue can start from there. POST back-fills one: it attaches an issue to a campaign that was already sent.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
})
  .get(async (_req, res) => {
    const issues = await listNewsletterHistory();
    return res.json({ since: issues[0]?.sentAt ?? null, issues });
  })
  .post(async (req, res) => {
    const parsed = AttachBodySchema.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }));
      const first = issues[0];
      throw new BadRequestError(first.path ? `${first.path}: ${first.message}` : first.message, { issues });
    }

    const entry = await attachNewsletterIssue(parsed.data.campaignId, parsed.data.issue);

    await recordAdminActionFromRequest(req, {
      action: 'email.job.newsletter_attached',
      target: { kind: 'settings', id: entry.campaignId, displayName: entry.subject },
      summary: `attached a newsletter issue to email job ${entry.subject}`,
      details: {
        issueId: entry.issueId,
        sourceCount: entry.featuredSources.length + entry.otherSources.length,
      },
    });

    return res.json(entry);
  });

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '512kb' } } };

export default handler;
