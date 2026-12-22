import { ADMIN_TAB_PARAM, toAbsoluteUrl } from '@bike4mind/common';
import { ADMIN_EMAIL_MARKETING_TAB_SLUG, EMAIL_MARKETING_SEARCH_KEYS } from './emailMarketingSearch';

/** Absolute link that opens one email campaign's detail in the admin console. */
export function buildEmailCampaignLink(origin: string, campaignId: string): string {
  const params = new URLSearchParams({
    [ADMIN_TAB_PARAM]: ADMIN_EMAIL_MARKETING_TAB_SLUG,
    [EMAIL_MARKETING_SEARCH_KEYS.campaign]: campaignId,
  });
  return toAbsoluteUrl(origin, `/admin?${params.toString()}`);
}
