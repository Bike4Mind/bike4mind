import { oneOf, parseObjectId } from '../adminSearchValues';

/**
 * The Email marketing tab's `/admin` search params, registered in adminTabParams.ts. They open one
 * campaign's detail, optionally at a section: the Manage Gears Promotions list links each bonus to
 * its campaign's Reward section. `section` is Admin Settings' param, hence `campaignSection`.
 */
export const ADMIN_EMAIL_MARKETING_TAB_SLUG = 'email-marketing';

export const EMAIL_MARKETING_SEARCH_KEYS = {
  view: 'emailView',
  campaign: 'emailCampaign',
  section: 'campaignSection',
} as const;

export const EMAIL_MARKETING_TAB_PARAMS = Object.values(EMAIL_MARKETING_SEARCH_KEYS);

export const EMAIL_MARKETING_VIEWS = ['templates', 'campaigns', 'audience'] as const;
export type EmailMarketingView = (typeof EMAIL_MARKETING_VIEWS)[number];

export const EMAIL_CAMPAIGN_SECTIONS = ['reward'] as const;
export type EmailCampaignSection = (typeof EMAIL_CAMPAIGN_SECTIONS)[number];

export type EmailMarketingSearch = {
  emailView?: EmailMarketingView;
  emailCampaign?: string;
  campaignSection?: EmailCampaignSection;
};

export const EMAIL_MARKETING_SEARCH_PARSERS = {
  [EMAIL_MARKETING_SEARCH_KEYS.view]: oneOf(EMAIL_MARKETING_VIEWS),
  [EMAIL_MARKETING_SEARCH_KEYS.campaign]: parseObjectId,
  [EMAIL_MARKETING_SEARCH_KEYS.section]: oneOf(EMAIL_CAMPAIGN_SECTIONS),
} as const;
