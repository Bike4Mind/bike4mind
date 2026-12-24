import type { MailHeaders } from '../utils/mailer/mailHeaders';

/** The RFC 8058 one-click target of campaign mail; served by apps/client/pages/api/email/one-click-unsubscribe.ts. */
export const CAMPAIGN_ONE_CLICK_UNSUBSCRIBE_API_PATH = '/api/email/one-click-unsubscribe';

/** The unsubscribe page; it reads the token from the fragment so the link never sends it to a server. */
export const campaignUnsubscribePageUrl = (baseUrl: string, trackingToken: string) =>
  `${baseUrl}/email/unsubscribe#token=${trackingToken}`;

/**
 * List-Unsubscribe and List-Unsubscribe-Post for one campaign recipient. The https target carries the attempt's
 * tracking token in the query, since a mail provider's one-click POST cannot use a fragment. A mailto target is
 * added only when a mailbox is given, because a mailto nothing processes would silently drop the request.
 */
export function campaignUnsubscribeHeaders(
  baseUrl: string,
  trackingToken: string,
  options: { mailto?: string } = {}
): MailHeaders {
  const https = `<${baseUrl}${CAMPAIGN_ONE_CLICK_UNSUBSCRIBE_API_PATH}?token=${encodeURIComponent(trackingToken)}>`;
  const mailto = options.mailto ? `, <mailto:${options.mailto}?subject=unsubscribe>` : '';
  return {
    'List-Unsubscribe': `${https}${mailto}`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
