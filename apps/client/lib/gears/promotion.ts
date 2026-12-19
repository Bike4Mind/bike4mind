/**
 * A gear promotion as one user sees it, shared by GET /api/gears/status and the Gears page.
 * The rules behind each state live in apps/client/server/services/gears/promotions.ts.
 */
export const GEAR_PROMOTION_STATES = [
  /** Active but its window has not opened yet. */
  'not_started',
  /** Paused by an admin: no claims until it resumes. */
  'paused',
  /** Eligible; the action is not done inside the window yet. */
  'not_done',
  /** Eligible and the action is done: claimable. */
  'ready',
  'claimed',
  /** Claimed while the daily reward budget was dry: paid by the hourly release. */
  'queued',
  /** Ended by an admin, past its window without the action done, or past its claim-by time. */
  'ended',
  /** The promotion's pool cannot cover another bonus. */
  'exhausted',
  /** This person has earned the campaign's per-person ceiling from its other bonuses. */
  'limit_reached',
  /** Not for this account: not a recipient of the campaign, staff, or refused by the reward gates. */
  'not_available',
] as const;

export type GearPromotionState = (typeof GEAR_PROMOTION_STATES)[number];

export interface GearPromotionView {
  key: string;
  credits: number;
  state: GearPromotionState;
  /** ISO timestamps. The action must finish in [startsAt, endsAt); a finished one can be claimed until claimBy. */
  startsAt: string;
  endsAt: string;
  claimBy: string;
  title: string | null;
  blurb: string | null;
}

/** Promotion keys are short slugs, also accepted from the `?gear=` query. */
export const GEAR_PROMOTION_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
