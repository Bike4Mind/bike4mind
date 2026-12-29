import type {
  CampaignBonus,
  CampaignBonusStatus,
  CreateCampaignBonusInput,
  UpdateCampaignBonusInput,
} from '@client/app/hooks/data/gearPromotions';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { DEFAULT_CAMPAIGN_TIME_ZONE, isoToZonedWallTime, zonedWallTimeToIso } from '@bike4mind/common';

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
  /** `datetime-local` wall time in `timeZone`; empty means "when the campaign is sent". */
  startsAt: string;
  endsAt: string;
  /** IANA zone Starts and Ends are entered in. */
  timeZone: string;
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
  draft: new Set([
    'action',
    'amount',
    'firstN',
    'startsAt',
    'endsAt',
    'timeZone',
    'claimGraceDays',
    'minSeconds',
    'blurb',
  ]),
  active: new Set(['firstN', 'endsAt', 'claimGraceDays', 'blurb']),
  paused: new Set(['firstN', 'endsAt', 'claimGraceDays', 'blurb']),
  ended: new Set(),
};

export const isEditable = (status: CampaignBonusStatus, field: keyof BonusForm) => EDITABLE[status].has(field);

const DAY_MS = 24 * 60 * 60 * 1000;

export const isRunning = (status: CampaignBonusStatus) => status === 'active' || status === 'paused';

/**
 * The status the admin can act on. A running bonus past its claim-by keeps its stored status, but no one
 * can claim it and the server refuses to extend it (updateGearPromotion), so it is as good as ended.
 */
export const effectiveStatus = (
  bonus: Pick<CampaignBonus, 'status' | 'claimBy'>,
  now: Date = new Date()
): CampaignBonusStatus => (isRunning(bonus.status) && now >= new Date(bonus.claimBy) ? 'ended' : bonus.status);

const wallTimeOf = (iso: string, timeZone: string) =>
  Number.isNaN(new Date(iso).getTime()) ? '' : isoToZonedWallTime(iso, timeZone);

/** The instant a form's wall time names in the form's zone. */
export const instantOf = (value: string, timeZone: string): string | undefined => zonedWallTimeToIso(value, timeZone);

export function formFromBonus(bonus: CampaignBonus): BonusForm {
  const minSeconds = bonus.trigger.params.minConnectedSeconds;
  const timeZone = bonus.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE;
  return {
    action: bonus.trigger.action,
    amount: String(bonus.reward.amount),
    firstN: bonus.firstN === null ? '' : String(bonus.firstN),
    startsAt: wallTimeOf(bonus.startsAt, timeZone),
    endsAt: wallTimeOf(bonus.endsAt, timeZone),
    timeZone,
    claimGraceDays: String(bonus.claimGraceDays ?? DEFAULT_CLAIM_GRACE_DAYS),
    minSeconds: typeof minSeconds === 'number' ? String(minSeconds) : '',
    blurb: bonus.blurb ?? '',
  };
}

/** A new draft: a week long, ending at the end of a day; the amount is left for the admin to choose. */
export function newBonusForm(
  action: string,
  now: Date = new Date(),
  timeZone: string = DEFAULT_CAMPAIGN_TIME_ZONE
): BonusForm {
  const weekOut = isoToZonedWallTime(new Date(now.getTime() + 7 * DAY_MS), timeZone);
  return {
    action,
    amount: '',
    firstN: '',
    startsAt: '',
    endsAt: `${weekOut.slice(0, 10)}T23:59`,
    timeZone,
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
  else if (
    form.startsAt &&
    new Date(instantOf(form.endsAt, form.timeZone) ?? '') <= new Date(instantOf(form.startsAt, form.timeZone) ?? '')
  )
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
    /** Priced as one person, as the server does, until the campaign has recipients. */
    noRecipients: recipients === 0,
    limitedByFirstN: firstN !== null && firstN < recipients,
    /** A running bonus never caps below what it already paid (updateGearPromotion keeps that floor). */
    flooredAtPaid: alreadyPaid > offered,
    maxSpend: Math.max(offered, alreadyPaid),
  };
}

/** The "= ..." working shown after a max spend. */
export function maxSpendWorking(live: ReturnType<typeof maxSpendOf>): string {
  if (live.flooredAtPaid) return '= already paid out';
  if (live.noRecipients) return `= 1 person x ${formatNumber(live.amount)}, no recipients counted yet`;
  return live.limitedByFirstN
    ? `= first ${formatNumber(live.people)} people x ${formatNumber(live.amount)}`
    : `= ${formatNumber(live.people)} recipients x ${formatNumber(live.amount)}`;
}

/** Why a bonus may not start or grow to this max spend; the same words as the server's refusal. */
export const overSpendLimitText = (maxSpend: number, limit: number) =>
  `This bonus could spend ${formatNumber(maxSpend)}; the platform limit is ${formatNumber(limit)}.`;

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
    ...(form.startsAt && { startsAt: instantOf(form.startsAt, form.timeZone) }),
    endsAt: instantOf(form.endsAt, form.timeZone) ?? '',
    timeZone: form.timeZone,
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
  // A new zone moves the instants the unchanged wall times name, so both are re-sent with it.
  const zoneChanged = changed('timeZone');
  if (zoneChanged) patch.timeZone = form.timeZone;
  if ((changed('startsAt') || zoneChanged) && form.startsAt) patch.startsAt = instantOf(form.startsAt, form.timeZone);
  if (changed('endsAt') || zoneChanged) patch.endsAt = instantOf(form.endsAt, form.timeZone);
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
    case 'timeZone':
      return 'timeZone';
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

export const formatDay = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone });

/** "CT" for America/Chicago; the GMT offset where Intl has no generic name. */
export const zoneAbbrev = (timeZone: string, at: string | Date = new Date()) =>
  new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortGeneric' })
    .formatToParts(new Date(at))
    .find(part => part.type === 'timeZoneName')?.value ?? timeZone;

const zoneLabels = new Map<string, string>();

const zoneLabel = (timeZone: string) => {
  let label = zoneLabels.get(timeZone);
  if (label === undefined) {
    let name: string | undefined;
    try {
      name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longGeneric' })
        .formatToParts(new Date())
        .find(part => part.type === 'timeZoneName')?.value;
    } catch {
      // A stored zone this browser's Intl lacks is listed by its IANA name.
    }
    label = name ? `${name} (${timeZone})` : timeZone;
    zoneLabels.set(timeZone, label);
  }
  return label;
};

let allZones: string[] | null = null;

/** Every zone the browser knows, the default first; `current` is kept even if the browser lacks it. */
export function timeZoneOptions(current: string): { value: string; label: string }[] {
  allZones ??= typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const zones = [DEFAULT_CAMPAIGN_TIME_ZONE, ...allZones.filter(zone => zone !== DEFAULT_CAMPAIGN_TIME_ZONE)];
  if (!zones.includes(current)) zones.splice(1, 0, current);
  return zones.map(zone => ({ value: zone, label: zoneLabel(zone) }));
}

export const formatWindow = (startsAt: string, endsAt: string, timeZone: string = DEFAULT_CAMPAIGN_TIME_ZONE) =>
  `${formatDay(startsAt, timeZone)} - ${formatDay(endsAt, timeZone)} ${zoneAbbrev(timeZone, endsAt)}`;

/** The claim-by a form would save: Ends plus the grace days, mirroring promotionClaimBy (GearPromotionModel.ts). */
export function claimByOf(form: Pick<BonusForm, 'endsAt' | 'claimGraceDays' | 'timeZone'>): Date | null {
  const graceDays = wholeOrNull(form.claimGraceDays);
  if (!form.endsAt || graceDays === null) return null;
  const ends = new Date(instantOf(form.endsAt, form.timeZone) ?? '');
  return Number.isNaN(ends.getTime()) ? null : new Date(ends.getTime() + graceDays * DAY_MS);
}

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
