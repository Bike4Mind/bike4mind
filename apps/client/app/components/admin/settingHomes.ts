import type { SettingKey } from '@bike4mind/common';
import { GROWTH_PRICING_SECTIONS } from './AdminGrowthPricingTab';
import { INVITE_CENTER_SECTION_PARAM, type InviteCenterSectionId } from './inviteCenterSearch';
import { AdminTab } from './adminSidebarConfig';
import { ADMIN_WAITLIST_TAB_SLUG } from './adminTabParams';
import { adminTabLinkSearch } from './adminTabSlugs';
import { adminHref } from './shared/AdminPointerLink';

/**
 * Settings edited on a dedicated admin page instead of Admin Settings. Admin Settings renders no
 * editor for any key here and links to its home instead, so no setting has two editors.
 * docs/pricing-settings-inventory.md records where each key is edited; update it when a key moves.
 */

export const SIGNUP_SCHEDULE_KEYS = [
  'signupGrantInitialCredits',
  'signupGrantDailyCredits',
  'signupGrantDripCap',
  'signupGrantInviteBonusCredits',
  'signupGrantSignupPoolDaily',
  'signupGrantTricklePoolDaily',
] as const satisfies readonly SettingKey[];

export const FREE_TIER_LIMIT_KEYS = [
  'freeTierDailySpendCapCredits',
  'freeTierDay1SpendCapCredits',
  'freeTierDays2To7SpendCapCredits',
] as const satisfies readonly SettingKey[];

export const SIGNUP_TIMING_KEYS = [
  'signupGrantActivityMinActiveSeconds',
  'signupGrantActivityPreviewTestMode',
  'signupUnlockPaymentHoldHours',
] as const satisfies readonly SettingKey[];

export const REWARD_KEYS = {
  referral: [
    'ReferralFirstAnswerCredits',
    'ReferralFirstPaymentCredits',
    'ReferralSecondPaymentCredits',
    'ReferralMilestones',
    'ReferralHoldDays',
    'ReferralInvitesPerUser',
    'ReferralLinkSignupsPerMonth',
    'ReferralAlertRewardsPerDay',
  ],
  gear: [
    'gearRewardMinAccountAgeDays',
    'gearPromotionMaxCredits',
    'gearPromotionMaxPool',
    'gearPromotionDefaultMinSeconds',
  ],
} as const satisfies Record<string, readonly SettingKey[]>;

export type SettingHomeId = 'growth-pricing' | 'invite-center-schedule' | 'invite-center-rewards';

export type SettingHome = {
  id: SettingHomeId;
  label: string;
  /** Completes "... edited on <label>." in the Admin Settings pointers. */
  summary: string;
  keys: readonly SettingKey[];
  /** Set for an Invite Center section; unset means the Growth and Pricing tab. */
  inviteSection?: InviteCenterSectionId;
};

export const SETTING_HOMES: readonly SettingHome[] = [
  {
    id: 'growth-pricing',
    label: 'Growth and Pricing',
    summary: 'Signup, usage metering, credit pricing, team-plan limits and the preference arena are edited on',
    keys: GROWTH_PRICING_SECTIONS.flatMap(section => section.keys),
  },
  {
    id: 'invite-center-schedule',
    label: 'Invite Center > Schedule',
    summary:
      'The signup credit schedule, the signup and trickle pools, activity and payment-unlock timing and the free-tier spend caps are edited in',
    keys: [...SIGNUP_SCHEDULE_KEYS, ...SIGNUP_TIMING_KEYS, ...FREE_TIER_LIMIT_KEYS],
    inviteSection: 'schedule',
  },
  {
    id: 'invite-center-rewards',
    label: 'Invite Center > Rewards',
    summary: 'Referral rewards for inviters and gear rewards are edited in',
    keys: [...REWARD_KEYS.referral, ...REWARD_KEYS.gear],
    inviteSection: 'rewards',
  },
];

/** The URL a setting home's pointer links to; useOpenSettingHome navigates to the same place in-app. */
export function settingHomeHref(home: Pick<SettingHome, 'inviteSection'>): string {
  if (!home.inviteSection) return adminHref(adminTabLinkSearch(AdminTab.GrowthPricing));
  return adminHref({ tab: ADMIN_WAITLIST_TAB_SLUG, [INVITE_CENTER_SECTION_PARAM]: home.inviteSection });
}

export const HOME_BY_KEY: ReadonlyMap<string, SettingHome> = new Map(
  SETTING_HOMES.flatMap(home => home.keys.map(key => [key, home] as const))
);
