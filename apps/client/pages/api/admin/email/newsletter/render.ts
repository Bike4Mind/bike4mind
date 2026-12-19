import { ApiKeyScope, EMAIL_CAMPAIGNS_READ, NewsletterIssueSchema } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { emailAssetPublicUrl } from '@bike4mind/server-utils/utils/emailAssetUrl';
import { EMAIL_ASSETS_PREFIX } from '@bike4mind/server-utils/utils/emailAssetsPrefix';
import { renderNewsletterIssue } from '@bike4mind/server-utils/email/newsletter/renderNewsletterIssue';

/**
 * Renders an authored newsletter issue into campaign template parts. Read-only: nothing is stored.
 * Readiness problems come back in a 200 so the author sees every one at once; only a malformed issue is a 400.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_READ },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const parsed = NewsletterIssueSchema.safeParse(req.body);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }));
    const first = issues[0];
    throw new BadRequestError(first.path ? `${first.path}: ${first.message}` : first.message, { issues });
  }
  const { subject, preheader, html, text, problems } = renderNewsletterIssue(parsed.data, {
    assetUrlPrefix: emailAssetPublicUrl(EMAIL_ASSETS_PREFIX),
  });
  return res.status(200).json({ subject, preheader, html, text, problems });
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '512kb' } } };

export default handler;
