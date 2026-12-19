import type {
  CampaignBonus,
  CampaignBonusStatus,
  CreateCampaignBonusInput,
  UpdateCampaignBonusInput,
} from '@client/app/hooks/data/gearPromotions';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';

/**
 * Pure state for the campaign Reward section: the editable form of one bonus, what it would spend,
 * and the PATCH/POST body it saves as. The server (apps/client/server/services/gears/promotionAdmin.ts)
 * is the authority on every rule mirrored here; this only keeps the form from offering what it refuses.
 */

export const VOICE_ACTION = 'b4m.voice.call_completed';

type ActionCopy = {
  /** Bold name in the bonus header and the max-spend breakdown. */
  name: string;
  /** Option in the Action select. */
  option: string;
  /** What a recipient has to do, for the activation summary. */
  describe: (params: Record<string, unknown>) => string;
};

const ACTION_COPY: Record<string, ActionCopy> = {
  [VOICE_ACTION]: {
    name: 'Voice call',
    option: 'Voice - finish a voice call',
    describe: params =>
      typeof params.minConnectedSeconds === 'number'
        ? `finish a voice call of ${params.minConnectedSeconds} seconds or more`
        : 'finish a voice call',
  },
};

/** An action the server lists but this build has no copy for still shows, by its id. */
export const actionCopy = (action: string): ActionCopy =>
  ACTION_COPY[action] ?? { name: action, option: action, describe: () => `complete ${action}` };

export type BonusForm = {
  action: string;
  amount: string;
  firstN: string;
  /** `datetime-local` value in the browser's zone; empty means "when the campaign is sent". */
  startsAt: string;
  endsAt: string;
  /** Days after Ends a reader can still claim; DEFAULT_CLAIM_GRACE_DAYS in GearPromotionModel.ts. */
  claimGraceDays: string;
  minSeconds: string;
  blurb: string;
};

export const DEFAULT_CLAIM_GRACE_DAYS = 7;
/** MAX_CLAIM_GRACE_DAYS in GearPromotionModel.ts. */
export const MAX_CLAIM_GRACE_DAYS = 60;

export type BonusField = keyof BonusForm | 'maxSpend';

/** Fields the server lets an admin change in each status (EDITABLE_FIELDS in promotionAdmin.ts). */
const EDITABLE: Record<CampaignBonusStatus, ReadonlySet<keyof BonusForm>> = {
  draft: new Set(['action', 'amount', 'firstN', 'startsAt', 'endsAt', 'claimGraceDays', 'minSeconds', 'blurb']),
  active: new Set(['firstN', 'endsAt', 'claimGraceDays', 'blurb']),
  paused: new Set(['firstN', 'endsAt', 'claimGraceDays', 'blurb']),
  ended: new Set(),
};

export const isEditable = (status: CampaignBonusStatus, field: keyof BonusForm) => EDITABLE[status].has(field);

export const isRunning = (status: CampaignBonusStatus) => status === 'active' || status === 'paused';

const pad = (value: number) => String(value).padStart(2, '0');

export function toDatetimeLocal(iso: string | Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export const fromDatetimeLocal = (value: string): string | undefined =>
  value ? new Date(value).toISOString() : undefined;

export function formFromBonus(bonus: CampaignBonus): BonusForm {
  const minSeconds = bonus.trigger.params.minConnectedSeconds;
  return {
    action: bonus.trigger.action,
    amount: String(bonus.reward.amount),
    firstN: bonus.firstN === null ? '' : String(bonus.firstN),
    startsAt: toDatetimeLocal(bonus.startsAt),
    endsAt: toDatetimeLocal(bonus.endsAt),
    claimGraceDays: String(bonus.claimGraceDays ?? DEFAULT_CLAIM_GRACE_DAYS),
    minSeconds: typeof minSeconds === 'number' ? String(minSeconds) : '',
    blurb: bonus.blurb ?? '',
  };
}

/** A new draft: a week long, ending at the end of a day; the amount is left for the admin to choose. */
export function newBonusForm(action: string, now: Date = new Date()): BonusForm {
  const ends = new Date(now);
  ends.setDate(ends.getDate() + 7);
  ends.setHours(23, 59, 0, 0);
  return {
    action,
    amount: '',
    firstN: '',
    startsAt: '',
    endsAt: toDatetimeLocal(ends),
    claimGraceDays: String(DEFAULT_CLAIM_GRACE_DAYS),
    minSeconds: '',
    blurb: '',
  };
}

export const sameForm = (a: BonusForm, b: BonusForm) =>
  (Object.keys(a) as (keyof BonusForm)[]).every(field => a[field] === b[field]);

const WHOLE = /^\d+$/;
const wholeOrNull = (value: string): number | null => (WHOLE.test(value.trim()) ? Number(value.trim()) : null);

export type FieldErrors = Partial<Record<BonusField, string>>;

/** The checks the form can make before a round trip; the server repeats them and adds its limits. */
export function validateForm(form: BonusForm, status: CampaignBonusStatus, claims = 0): FieldErrors {
  const errors: FieldErrors = {};
  const amount = wholeOrNull(form.amount);
  if (amount === null || amount < 1) errors.amount = 'Enter a whole number of credits.';
  if (form.firstN.trim()) {
    const firstN = wholeOrNull(form.firstN);
    if (firstN === null || firstN < 1) errors.firstN = 'Enter a whole number of people.';
    else if (isRunning(status) && firstN < claims)
      errors.firstN = `Can't be lower than the ${claims.toLocaleString('en-US')} people who already claimed it.`;
  }
  if (form.minSeconds.trim()) {
    const seconds = wholeOrNull(form.minSeconds);
    if (seconds === null || seconds < 1 || seconds > 3600) errors.minSeconds = 'Enter 1 to 3,600 seconds.';
  }
  const graceDays = wholeOrNull(form.claimGraceDays);
  if (graceDays === null || graceDays > MAX_CLAIM_GRACE_DAYS)
    errors.claimGraceDays = `Enter 0 to ${MAX_CLAIM_GRACE_DAYS} days.`;
  if (!form.endsAt) errors.endsAt = 'Pick when the bonus ends.';
  else if (form.startsAt && new Date(form.endsAt) <= new Date(form.startsAt))
    errors.endsAt = 'Ends must be after Starts.';
  return errors;
}

/** The people a bonus could pay, mirroring computePoolMaxCredits (GearPromotionModel.ts). */
export function maxSpendOf(form: BonusForm, recipients: number, alreadyPaid = 0) {
  const amount = wholeOrNull(form.amount) ?? 0;
  const firstN = form.firstN.trim() ? wholeOrNull(form.firstN) : null;
  const people = firstN === null ? recipients : Math.min(recipients, firstN);
  const offered = amount * Math.max(people, 1);
  return {
    amount,
    people,
    limitedByFirstN: firstN !== null && firstN < recipients,
    /** A running bonus never caps below what it already paid (updateGearPromotion keeps that floor). */
    flooredAtPaid: alreadyPaid > offered,
    maxSpend: Math.max(offered, alreadyPaid),
  };
}

/** The "= ..." working shown after a max spend. */
export function maxSpendWorking(live: ReturnType<typeof maxSpendOf>): string {
  if (live.flooredAtPaid) return '= already paid out';
  return live.limitedByFirstN
    ? `= first ${formatNumber(live.people)} people x ${formatNumber(live.amount)}`
    : `= ${formatNumber(live.people)} recipients x ${formatNumber(live.amount)}`;
}

function triggerOf(form: BonusForm) {
  const params: Record<string, unknown> = {};
  const seconds = wholeOrNull(form.minSeconds);
  if (form.action === VOICE_ACTION && seconds !== null) params.minConnectedSeconds = seconds;
  return { kind: 'action' as const, action: form.action, params };
}

const textOrNull = (value: string) => (value.trim() ? value.trim() : null);

export function createBody(form: BonusForm, campaignId: string): CreateCampaignBonusInput {
  return {
    campaignRef: { channel: 'email', id: campaignId },
    trigger: triggerOf(form),
    reward: { kind: 'credits', amount: wholeOrNull(form.amount) ?? 0 },
    firstN: wholeOrNull(form.firstN),
    ...(form.startsAt && { startsAt: fromDatetimeLocal(form.startsAt) }),
    endsAt: fromDatetimeLocal(form.endsAt) ?? '',
    claimGraceDays: wholeOrNull(form.claimGraceDays) ?? DEFAULT_CLAIM_GRACE_DAYS,
    blurb: textOrNull(form.blurb),
  };
}

/** Only the fields that changed and that the bonus's status still lets change. */
export function patchBody(saved: BonusForm, form: BonusForm, status: CampaignBonusStatus): UpdateCampaignBonusInput {
  const changed = (field: keyof BonusForm) => saved[field] !== form[field] && isEditable(status, field);
  const patch: UpdateCampaignBonusInput = {};
  if (changed('action') || changed('minSeconds')) patch.trigger = triggerOf(form);
  if (changed('amount')) patch.reward = { kind: 'credits', amount: wholeOrNull(form.amount) ?? 0 };
  if (changed('firstN')) patch.firstN = wholeOrNull(form.firstN);
  if (changed('startsAt') && form.startsAt) patch.startsAt = fromDatetimeLocal(form.startsAt);
  if (changed('endsAt')) patch.endsAt = fromDatetimeLocal(form.endsAt);
  if (changed('claimGraceDays')) patch.claimGraceDays = wholeOrNull(form.claimGraceDays) ?? DEFAULT_CLAIM_GRACE_DAYS;
  if (changed('blurb')) patch.blurb = textOrNull(form.blurb);
  return patch;
}

/** Maps the `field` of a 400 from the admin API onto the input that shows it. */
export function formFieldOf(serverField: unknown): BonusField | null {
  switch (serverField) {
    case 'reward.amount':
    case 'reward':
      return 'amount';
    case 'firstN':
      return 'firstN';
    case 'startsAt':
      return 'startsAt';
    case 'endsAt':
      return 'endsAt';
    case 'claimGraceDays':
      return 'claimGraceDays';
    case 'trigger.params':
      return 'minSeconds';
    case 'trigger.action':
    case 'trigger':
      return 'action';
    case 'blurb':
      return 'blurb';
    case 'maxSpend':
      return 'maxSpend';
    default:
      return null;
  }
}

export const formatNumber = (value: number) => value.toLocaleString('en-US');
export const formatCredits = (value: number) => `${formatNumber(value)} credits`;

export const formatDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export const formatWindow = (startsAt: string, endsAt: string) => `${formatDay(startsAt)} - ${formatDay(endsAt)}`;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The claim-by a form would save: Ends plus the grace days, mirroring promotionClaimBy (GearPromotionModel.ts). */
export function claimByOf(form: Pick<BonusForm, 'endsAt' | 'claimGraceDays'>): Date | null {
  const graceDays = wholeOrNull(form.claimGraceDays);
  if (!form.endsAt || graceDays === null) return null;
  const ends = new Date(form.endsAt);
  return Number.isNaN(ends.getTime()) ? null : new Date(ends.getTime() + graceDays * DAY_MS);
}

/** "Mon, Dec 28, 12:00 PM CST" in the admin's zone. */
export const formatDateTime = (value: string | Date) =>
  new Date(value).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

/**
 * The chip for a bonus. A running bonus past its Ends takes no new qualifying actions: until its
 * claim-by it reads "Claims open" (readers who finished in time can still claim), then Ended, as
 * claims and the Gears page treat it (promotions.ts); its stored status only changes when ended.
 */
export function statusOf(
  bonus: {
    status: CampaignBonusStatus;
    endsAt: string;
    claimBy?: string;
    stats: Pick<CampaignBonus['stats'], 'fullyClaimed'>;
  },
  now: Date = new Date()
): {
  tone: AdminStatusTone;
  label: string;
} {
  if (isRunning(bonus.status) && new Date(bonus.endsAt) <= now) {
    const claimsOpen = bonus.status === 'active' && bonus.claimBy && now < new Date(bonus.claimBy);
    return claimsOpen && !bonus.stats.fullyClaimed
      ? { tone: 'warn', label: 'Claims open' }
      : { tone: 'neutral', label: 'Ended' };
  }
  if (isRunning(bonus.status) && bonus.stats.fullyClaimed) return { tone: 'neutral', label: 'Fully claimed' };
  switch (bonus.status) {
    case 'active':
      return { tone: 'good', label: 'Active' };
    case 'paused':
      return { tone: 'warn', label: 'Paused' };
    case 'ended':
      return { tone: 'neutral', label: 'Ended' };
    default:
      return { tone: 'neutral', label: 'Draft' };
  }
}

export const bonusLink = (origin: string, key: string) => `${origin}/gears?gear=${encodeURIComponent(key)}`;
