import { z } from 'zod';
import { withTransaction } from '@bike4mind/db-core';
import {
  BadRequestError,
  ConflictError,
  DEFAULT_CAMPAIGN_TIME_ZONE,
  EMAIL_CAMPAIGNS_BROAD_SEND,
  EmailJobStatus,
  ForbiddenError,
  NotFoundError,
  isInternalStaffEmail,
  isValidTimeZone,
} from '@bike4mind/common';
import {
  CAMPAIGN_CHANNELS,
  GearPromotionRewardSchema,
  GearPromotionTriggerSchema,
  GearPromotion,
  gearPromotionRepository,
  type CampaignRef,
  type GearPromotionStatus,
  type GearPromotionTrigger,
  type IGearPromotionDocument,
  DEFAULT_CLAIM_GRACE_DAYS,
  MAX_CLAIM_GRACE_DAYS,
  promotionClaimBy,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { gearPromotionCampaignRepository } from '@bike4mind/database/models/content/GearPromotionCampaignModel';
import { emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { heldCreditRewardRepository } from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import {
  configuredInternalStaffDomains,
  resolveEligibleRecipients,
} from '@bike4mind/server-utils/email/emailRecipients';
import type { CampaignSendActor, CampaignSender } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { poolMaxCreditsFor } from '@bike4mind/server-utils/gearPromotions/campaignPools';
import { DEFAULT_MIN_CONNECTED_SECONDS, gearPromoTxId, promotionActionEntries, promotionGearKey } from './promotions';

/**
 * Campaign bonuses (gear promotions), the admin side: drafts, the state machine, the campaign's
 * per-person ceiling and the Reward section's stats. Routes: pages/api/admin/gear-promotions/*.
 * The engine that pays them is promotions.ts / promotionClaim.ts; the model is GearPromotionModel.ts.
 *
 * Max spend is never typed: it is recipients x bonus (or first N x bonus), stored as pool.maxCredits
 * and re-capped on the delivered count when the campaign's send completes (campaignPools.ts).
 */

/** `errorCode` of the 403 when an API key, MCP or chat tool tries to activate a bonus. */
export const HUMAN_ACTIVATION_REQUIRED = 'human_activation_required';
/** `errorCode` of the 409 for an edit to a field that is locked in the bonus's status. */
export const GEAR_PROMOTION_FIELD_LOCKED = 'gear_promotion_field_locked';

const KEY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const VOICE_ACTION = 'b4m.voice.call_completed';

const CampaignRefInputSchema = z.object({ channel: z.enum(CAMPAIGN_CHANNELS), id: z.string().trim().min(1).max(64) });
const FirstNSchema = z.number().int().min(1).nullable();
const TitleSchema = z.string().trim().max(80).nullable();
const BlurbSchema = z.string().trim().max(200).nullable();
const ClaimGraceDaysSchema = z.number().int().min(0).max(MAX_CLAIM_GRACE_DAYS);
const TimeZoneSchema = z.string().trim().min(1).max(64).refine(isValidTimeZone, 'Pick a valid time zone.');

// z.coerce.date() alone reads null as 1970-01-01; only a string, epoch ms or Date is a date here.
const DateInputSchema = z.union([z.string().min(1), z.number(), z.date()]).pipe(z.coerce.date());

export const CreateGearPromotionSchema = z.strictObject({
  key: z.string().trim().min(1).max(64).regex(KEY_PATTERN).optional(),
  campaignRef: CampaignRefInputSchema,
  trigger: GearPromotionTriggerSchema,
  reward: GearPromotionRewardSchema,
  firstN: FirstNSchema.optional(),
  startsAt: DateInputSchema.optional(),
  endsAt: DateInputSchema,
  claimGraceDays: ClaimGraceDaysSchema.optional(),
  timeZone: TimeZoneSchema.optional(),
  title: TitleSchema.optional(),
  blurb: BlurbSchema.optional(),
});
export type CreateGearPromotionInput = z.infer<typeof CreateGearPromotionSchema>;

export const UpdateGearPromotionSchema = z
  .strictObject({
    key: z.string().trim().min(1).max(64).regex(KEY_PATTERN),
    trigger: GearPromotionTriggerSchema,
    reward: GearPromotionRewardSchema,
    firstN: FirstNSchema,
    startsAt: DateInputSchema,
    endsAt: DateInputSchema,
    claimGraceDays: ClaimGraceDaysSchema,
    timeZone: TimeZoneSchema,
    title: TitleSchema,
    blurb: BlurbSchema,
  })
  .partial();
export type UpdateGearPromotionInput = z.infer<typeof UpdateGearPromotionSchema>;

export const ActivateGearPromotionSchema = z.strictObject({ confirmMaxSpend: z.number().int().min(0) });

export const CampaignCeilingSchema = z.strictObject({
  perPersonMaxCredits: z.number().int().min(1).max(10_000_000).nullable(),
});

const fieldError = (field: string, message: string) => new BadRequestError(message, { field });

/** Platform limits from admin settings, with the code defaults when unset. */
export async function loadGearPromotionLimits(): Promise<{
  maxCreditsPerPerson: number;
  maxPool: number | null;
  defaultMinSeconds: number;
}> {
  const [maxCredits, maxPool, minSeconds] = await Promise.all([
    adminSettingsRepository.getSettingsValue('gearPromotionMaxCredits'),
    adminSettingsRepository.getSettingsValue('gearPromotionMaxPool'),
    adminSettingsRepository.getSettingsValue('gearPromotionDefaultMinSeconds'),
  ]);
  const positive = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;
  return {
    maxCreditsPerPerson: positive(maxCredits) ? maxCredits : 10_000,
    // 0 or unset: the safety ceiling is off.
    maxPool: positive(maxPool) ? maxPool : null,
    defaultMinSeconds: positive(minSeconds) ? minSeconds : DEFAULT_MIN_CONNECTED_SECONDS,
  };
}

type Campaign = { ref: CampaignRef; name: string; date: Date };

/** The campaign a bonus is attached to; for email, its EmailJob. */
async function loadCampaign(ref: CampaignRef): Promise<Campaign> {
  const job = await emailJobRepository.findById(ref.id);
  if (!job) throw fieldError('campaignRef', 'No email campaign has that id.');
  return { ref, name: job.name, date: new Date(job.scheduledAt ?? job.createdAt ?? Date.now()) };
}

/** A run in these statuses has stopped sending, so its delivered count is final. */
const SEND_FINISHED: ReadonlySet<string> = new Set([
  EmailJobStatus.COMPLETED,
  EmailJobStatus.FAILED,
  EmailJobStatus.CANCELLED,
]);

/**
 * Who could claim a bonus on the campaign: the signed-in users it reached once the send finished,
 * the eligible users of its audience before that. Mid-send it takes the larger of the two, so a bonus
 * activated then is not capped at a partial count; the completion recount (campaignPools.ts) lowers it.
 * Subscribers without an account cannot claim, so are not counted. `staff` is how many of `recipients`
 * are on a staff domain, always from the same source as `recipients`.
 */
export async function campaignRecipientCount(ref: CampaignRef): Promise<{ recipients: number; staff: number }> {
  const staffDomains = configuredInternalStaffDomains();
  const job = await emailJobRepository.findById(ref.id);
  const delivered = (await emailSendAttemptRepository.hasDeliveredToRealRecipients(ref.id))
    ? await emailSendAttemptRepository.countDeliveredUsers(ref.id, staffDomains)
    : null;
  if (delivered !== null && (!job || SEND_FINISHED.has(job.status))) return delivered;
  if (!job?.recipientFilter) return delivered ?? { recipients: 0, staff: 0 };
  const audience = await resolveEligibleRecipients({
    filter: job.recipientFilter,
    category: job.category,
    staffDomains,
  });
  const users = audience.filter(recipient => recipient.type === 'user');
  if (delivered !== null && delivered.recipients >= users.length) return delivered;
  return {
    recipients: users.length,
    staff: users.filter(user => isInternalStaffEmail(user.email, staffDomains)).length,
  };
}

/** Checks the trigger names a registered action with valid params, filling the voice default. */
function normalizeTrigger(trigger: GearPromotionTrigger, defaultMinSeconds: number): GearPromotionTrigger {
  const entry = promotionActionEntries().find(candidate => candidate.action === trigger.action);
  if (!entry) throw fieldError('trigger.action', `No bonus can be attached to "${trigger.action}".`);
  const params = { ...trigger.params };
  if (trigger.action === VOICE_ACTION && params.minConnectedSeconds === undefined) {
    params.minConnectedSeconds = defaultMinSeconds;
  }
  const parsed = entry.paramsSchema.safeParse(params);
  if (!parsed.success)
    throw fieldError('trigger.params', `Invalid params for ${trigger.action}: ${parsed.error.message}`);
  return { ...trigger, params: parsed.data };
}

const creditsOf = (promotion: Pick<IGearPromotionDocument, 'reward'>) =>
  promotion.reward.kind === 'credits' ? promotion.reward.amount : 0;

async function assertAmountWithinLimits(ref: CampaignRef, amount: number, maxCreditsPerPerson: number) {
  if (amount > maxCreditsPerPerson) throw fieldError('reward.amount', `Up to ${maxCreditsPerPerson} credits.`);
  const ceiling = (await gearPromotionCampaignRepository.findByCampaign(ref))?.perPersonMaxCredits ?? null;
  if (ceiling !== null && amount > ceiling) {
    throw fieldError(
      'reward.amount',
      `The campaign's per-person ceiling is ${ceiling} credits, so no one could earn this bonus.`
    );
  }
}

function assertWindow(startsAt: Date, endsAt: Date) {
  if (endsAt <= startsAt) throw fieldError('endsAt', 'Ends must be after Starts.');
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `<gear>-<mon><day>` from the campaign date (e.g. voice-dec18), suffixed -2, -3... when taken. */
async function generateKey(trigger: GearPromotionTrigger, campaignDate: Date): Promise<string> {
  const gear = promotionActionEntries().find(entry => entry.action === trigger.action)?.gearKey ?? 'bonus';
  const base = `${gear}-${MONTHS[campaignDate.getUTCMonth()]}${campaignDate.getUTCDate()}`;
  for (let suffix = 1; suffix < 100; suffix++) {
    const key = suffix === 1 ? base : `${base}-${suffix}`;
    if (!(await gearPromotionRepository.findByKey(key))) return key;
  }
  throw new ConflictError('Could not pick a free key for this bonus. Give it one.');
}

async function assertKeyFree(key: string, exceptId?: string) {
  const existing = await gearPromotionRepository.findByKey(key);
  if (existing && idOf(existing) !== exceptId) throw fieldError('key', `The key "${key}" is already used.`);
}

async function findPromotion(id: string): Promise<IGearPromotionDocument> {
  const promotion = await gearPromotionRepository.findById(id);
  if (!promotion) throw new NotFoundError('Bonus not found');
  return promotion;
}

export async function createGearPromotion(
  input: CreateGearPromotionInput,
  createdBy: string
): Promise<IGearPromotionDocument> {
  const campaign = await loadCampaign(input.campaignRef);
  const limits = await loadGearPromotionLimits();
  const trigger = normalizeTrigger(input.trigger, limits.defaultMinSeconds);
  await assertAmountWithinLimits(campaign.ref, input.reward.amount, limits.maxCreditsPerPerson);
  // No Starts: the bonus opens with the campaign's send date, or now for an unscheduled campaign.
  const startsAt = input.startsAt ?? new Date(Math.max(Date.now(), campaign.date.getTime()));
  assertWindow(startsAt, input.endsAt);
  const key = input.key ?? (await generateKey(trigger, campaign.date));
  await assertKeyFree(key);

  const { recipients, staff } = await campaignRecipientCount(campaign.ref);
  const draft = { reward: input.reward, pool: { maxClaims: input.firstN ?? null } };
  // The model, not the repository's create: its input type wants the whole mongoose Document.
  const created = await GearPromotion.create({
    key,
    campaignRef: campaign.ref,
    trigger,
    reward: input.reward,
    pool: {
      ...draft.pool,
      recipients,
      recipientsStaff: staff,
      maxCredits: poolMaxCreditsFor(draft, recipients),
    },
    granted: { credits: 0, claims: 0 },
    startsAt,
    endsAt: input.endsAt,
    claimGraceDays: input.claimGraceDays ?? DEFAULT_CLAIM_GRACE_DAYS,
    timeZone: input.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE,
    status: 'draft',
    title: input.title ?? null,
    blurb: input.blurb ?? null,
    createdBy,
  });
  return created.toJSON() as IGearPromotionDocument;
}

/** Fields an admin may change in each status (action and amount lock once it runs). */
const EDITABLE_FIELDS: Record<GearPromotionStatus, ReadonlySet<keyof UpdateGearPromotionInput>> = {
  draft: new Set([
    'key',
    'trigger',
    'reward',
    'firstN',
    'startsAt',
    'endsAt',
    'claimGraceDays',
    'timeZone',
    'title',
    'blurb',
  ]),
  active: new Set(['firstN', 'endsAt', 'claimGraceDays', 'title', 'blurb']),
  paused: new Set(['firstN', 'endsAt', 'claimGraceDays', 'title', 'blurb']),
  ended: new Set(),
};

export type PromotionChange = { before: IGearPromotionDocument; after: IGearPromotionDocument };

export type UpdateResult = PromotionChange & {
  /** The edit raised a running bonus's max spend; its strict audit ran inside the write's transaction. */
  raisedMaxSpend: boolean;
};

/** A sent `?gear=<key>` link and a sent `{{gearLink}}` would stop resolving if the bonus were renamed or removed. */
async function assertLinksNotSent(promotion: IGearPromotionDocument, what: string) {
  if (await emailSendAttemptRepository.hasDeliveredToRealRecipients(promotion.campaignRef.id)) {
    throw new ConflictError(`The campaign has been sent, so its bonus links are out: ${what}.`, {
      errorCode: GEAR_PROMOTION_FIELD_LOCKED,
      fields: ['key'],
    });
  }
}

/**
 * `sender`: who edits. Raising a running bonus's max spend commits more credits than were confirmed at
 * activation, so it needs the same person-with-email:send that activation does.
 */
export async function updateGearPromotion(
  id: string,
  patch: UpdateGearPromotionInput,
  sender: CampaignSender,
  /** Records a raise of a running bonus's max spend; runs in the write's transaction, so a failure rolls it back. */
  auditRaise: (change: PromotionChange) => Promise<unknown>
): Promise<UpdateResult> {
  const before = await findPromotion(id);
  const editable = EDITABLE_FIELDS[before.status];
  const locked = (Object.keys(patch) as (keyof UpdateGearPromotionInput)[]).filter(field => !editable.has(field));
  if (locked.length > 0) {
    throw new ConflictError(`Locked while the bonus is ${before.status}: ${locked.join(', ')}.`, {
      errorCode: GEAR_PROMOTION_FIELD_LOCKED,
      fields: locked,
    });
  }

  const limits = await loadGearPromotionLimits();
  const running = before.status !== 'draft';
  const set: Record<string, unknown> = {};

  if (patch.trigger) set.trigger = normalizeTrigger(patch.trigger, limits.defaultMinSeconds);
  if (patch.reward) {
    await assertAmountWithinLimits(before.campaignRef, patch.reward.amount, limits.maxCreditsPerPerson);
    set.reward = patch.reward;
  }
  if (patch.key !== undefined && patch.key !== before.key) {
    await assertLinksNotSent(before, 'rename it and those links would find no bonus');
    await assertKeyFree(patch.key, idOf(before));
    set.key = patch.key;
  }
  // Past claim-by nothing more can be claimed; a later Ends or claim period would re-open payouts.
  if (running && (patch.endsAt || patch.claimGraceDays !== undefined) && new Date() >= promotionClaimBy(before)) {
    throw fieldError(
      patch.endsAt ? 'endsAt' : 'claimGraceDays',
      'The time to claim this bonus has passed, so its window can no longer change.'
    );
  }
  const startsAt = patch.startsAt ?? before.startsAt;
  const endsAt = patch.endsAt ?? before.endsAt;
  if (patch.startsAt || patch.endsAt) assertWindow(new Date(startsAt), new Date(endsAt));
  if (running && patch.endsAt && patch.endsAt < new Date(before.endsAt)) {
    throw fieldError('endsAt', 'Ends can be extended while the bonus runs, not brought forward. End it instead.');
  }
  if (patch.startsAt) set.startsAt = patch.startsAt;
  if (patch.endsAt) set.endsAt = patch.endsAt;
  if (patch.timeZone) set.timeZone = patch.timeZone;
  if (patch.claimGraceDays !== undefined) {
    const claimBy = promotionClaimBy({ endsAt: new Date(endsAt), claimGraceDays: patch.claimGraceDays });
    if (running && claimBy < promotionClaimBy(before)) {
      throw fieldError(
        'claimGraceDays',
        'The claim period can be extended while the bonus runs, not shortened. End it instead.'
      );
    }
    set.claimGraceDays = patch.claimGraceDays;
  }
  if (patch.firstN !== undefined) {
    if (patch.firstN !== null && patch.firstN < before.granted.claims) {
      throw fieldError('firstN', `Can't be lower than the ${before.granted.claims} people who already claimed it.`);
    }
    set['pool.maxClaims'] = patch.firstN;
  }
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.blurb !== undefined) set.blurb = patch.blurb;

  let raisedMaxSpend = false;
  if (patch.reward || patch.firstN !== undefined) {
    const next = {
      reward: (set.reward as IGearPromotionDocument['reward'] | undefined) ?? before.reward,
      pool: { maxClaims: patch.firstN !== undefined ? patch.firstN : before.pool.maxClaims },
    };
    const counted = running ? null : await campaignRecipientCount(before.campaignRef);
    const recipients = counted?.recipients ?? before.pool.recipients ?? 0;
    const maxCredits = Math.max(poolMaxCreditsFor(next, recipients), before.granted.credits);
    if (running && maxCredits > (before.pool.maxCredits ?? 0)) {
      if (sender.actor !== 'session') {
        throw new ForbiddenError("A running bonus's max spend is raised by a person in the admin console.", {
          errorCode: HUMAN_ACTIVATION_REQUIRED,
        });
      }
      if (!sender.mayBroadSend) {
        throw new ForbiddenError(
          `Raising this running bonus's max spend to ${maxCredits} credits needs the email:send permission.`,
          { field: 'firstN', required_any_of: [...EMAIL_CAMPAIGNS_BROAD_SEND] }
        );
      }
      assertWithinSafetyCeiling(maxCredits, limits.maxPool);
      raisedMaxSpend = true;
    }
    if (counted) {
      set['pool.recipients'] = counted.recipients;
      set['pool.recipientsStaff'] = counted.staff;
    }
    set['pool.maxCredits'] = maxCredits;
    // A person set this running cap, so the completion recount may not take it above it (setPoolCap).
    if (running) set['pool.confirmedMaxCredits'] = maxCredits;
  }

  if (Object.keys(set).length === 0) return { before, after: before, raisedMaxSpend: false };
  // The status filter keeps an edit from landing on a bonus that changed status since it was read. An
  // edit that re-validated the cap needs the same audience and grants: a recount can change the
  // audience without changing the cap, and a concurrent claim can make the new cap too low.
  const validatedPool = patch.reward || patch.firstN !== undefined ? before : undefined;
  const write = async (): Promise<UpdateResult> => {
    const after = await gearPromotionRepository.transition(id, [before.status], before.status, set, validatedPool);
    if (!after) throw new ConflictError('The bonus changed while it was being edited. Reload and try again.');
    const change = { before, after };
    if (raisedMaxSpend) await auditRaise(change);
    return { ...change, raisedMaxSpend };
  };
  return raisedMaxSpend ? withTransaction(write) : write();
}

export async function removeGearPromotion(id: string): Promise<IGearPromotionDocument> {
  const promotion = await findPromotion(id);
  if (promotion.status !== 'draft') {
    throw new ConflictError('Only a draft bonus can be removed. End it instead.', { status: promotion.status });
  }
  await assertLinksNotSent(promotion, 'remove it and those links would find no bonus');
  if (!(await gearPromotionRepository.deleteDraft(id)))
    throw new ConflictError('The bonus changed while it was being removed. Reload and try again.');
  return promotion;
}

function assertWithinSafetyCeiling(maxCredits: number, maxPool: number | null) {
  if (maxPool !== null && maxCredits > maxPool) {
    throw fieldError(
      'maxSpend',
      `This bonus could spend ${maxCredits.toLocaleString('en-US')}; the platform limit is ${maxPool.toLocaleString('en-US')}.`
    );
  }
}

export type PromotionTransition = 'activate' | 'pause' | 'resume' | 'end';

const TRANSITIONS: Record<PromotionTransition, { from: GearPromotionStatus[]; to: GearPromotionStatus }> = {
  activate: { from: ['draft'], to: 'active' },
  pause: { from: ['active'], to: 'paused' },
  resume: { from: ['paused'], to: 'active' },
  end: { from: ['active', 'paused'], to: 'ended' },
};

const TRANSITION_PAST: Record<PromotionTransition, string> = {
  activate: 'activated',
  pause: 'paused',
  resume: 'resumed',
  end: 'ended',
};

export type TransitionRequest = {
  id: string;
  transition: PromotionTransition;
  actor: CampaignSendActor;
  userId: string;
  /** Required to activate: the computed max spend the person typed to confirm it. */
  confirmMaxSpend?: number;
  /** Runs inside the status change's transaction, so a strict audit that fails rolls it back. */
  audit: (change: PromotionChange) => Promise<unknown>;
};

/**
 * Moves a bonus through draft -> active <-> paused -> ended. Activation re-counts the recipients,
 * re-caps the pool and requires `confirmMaxSpend` to equal it; it is for a person only.
 */
export async function transitionGearPromotion(request: TransitionRequest): Promise<PromotionChange> {
  const { id, transition, actor } = request;
  const { from, to } = TRANSITIONS[transition];
  if (transition === 'activate' && actor !== 'session') {
    throw new ForbiddenError('A bonus is activated by a person in the admin console. Agents can only draft it.', {
      errorCode: HUMAN_ACTIVATION_REQUIRED,
    });
  }
  const before = await findPromotion(id);
  if (!from.includes(before.status)) {
    const article = /^[aeiou]/.test(before.status) ? 'An' : 'A';
    throw new ConflictError(`${article} ${before.status} bonus can't be ${TRANSITION_PAST[transition]}.`, {
      status: before.status,
    });
  }

  const set: Record<string, unknown> = {};
  if (transition === 'activate')
    Object.assign(set, await activationChecks(before, request.confirmMaxSpend), { activatedBy: request.userId });

  return withTransaction(async () => {
    // The max spend was checked and confirmed against `before`: an edit to the amount or first N since
    // moves the draft's pool, and then activation is refused rather than confirming the old number.
    const unchanged = transition === 'activate' ? before : undefined;
    const after = await gearPromotionRepository.transition(id, from, to, set, unchanged);
    if (!after) throw new ConflictError('The bonus changed while this was being checked. Reload and try again.');
    const change = { before, after };
    await request.audit(change);
    return change;
  });
}

async function activationChecks(promotion: IGearPromotionDocument, confirmMaxSpend: number | undefined) {
  if (!promotionGearKey(promotion)) {
    throw new BadRequestError('This server cannot run that action or reward yet.', { field: 'trigger.action' });
  }
  if (new Date(promotion.endsAt) <= new Date()) throw fieldError('endsAt', 'Ends is in the past.');
  const limits = await loadGearPromotionLimits();
  const amount = creditsOf(promotion);
  await assertAmountWithinLimits(promotion.campaignRef, amount, limits.maxCreditsPerPerson);
  const { recipients, staff } = await campaignRecipientCount(promotion.campaignRef);
  const maxCredits = poolMaxCreditsFor(promotion, recipients);
  assertWithinSafetyCeiling(maxCredits, limits.maxPool);
  if (confirmMaxSpend !== maxCredits) {
    throw new BadRequestError(`This bonus could spend ${maxCredits} credits. Type that number to activate it.`, {
      field: 'confirmMaxSpend',
      maxSpend: maxCredits,
      recipients,
      recipientsStaff: staff,
    });
  }
  return {
    'pool.recipients': recipients,
    'pool.recipientsStaff': staff,
    'pool.maxCredits': maxCredits,
    'pool.confirmedMaxCredits': maxCredits,
  };
}

export type RecountRequest = {
  id: string;
  sender: CampaignSender;
  /** The re-counted max spend the person typed to confirm it. */
  confirmMaxSpend: number;
  /** Runs inside the write's transaction, so a strict audit that fails rolls it back. */
  audit: (change: PromotionChange) => Promise<unknown>;
};

/**
 * Re-counts a running (active or paused) bonus's recipients and sets its max spend to recipients x bonus
 * (or first N x bonus), confirmed by a person as activation is: `confirmMaxSpend` must equal the new
 * figure, which the 400 returns. It can raise the cap past what was confirmed before, so it is for a
 * person with email:send only, and stays within the platform safety ceiling. Never below what was granted.
 */
export async function recountGearPromotion(request: RecountRequest): Promise<PromotionChange> {
  const { id, sender } = request;
  if (sender.actor !== 'session') {
    throw new ForbiddenError("A bonus's max spend is re-counted by a person in the admin console.", {
      errorCode: HUMAN_ACTIVATION_REQUIRED,
    });
  }
  if (!sender.mayBroadSend) {
    throw new ForbiddenError("Re-counting a running bonus's max spend needs the email:send permission.", {
      required_any_of: [...EMAIL_CAMPAIGNS_BROAD_SEND],
    });
  }
  const before = await findPromotion(id);
  if (before.status !== 'active' && before.status !== 'paused') {
    throw new ConflictError('Only an active or paused bonus can be re-counted.', { status: before.status });
  }
  const limits = await loadGearPromotionLimits();
  const { recipients, staff } = await campaignRecipientCount(before.campaignRef);
  const maxCredits = Math.max(poolMaxCreditsFor(before, recipients), before.granted.credits);
  assertWithinSafetyCeiling(maxCredits, limits.maxPool);
  if (request.confirmMaxSpend !== maxCredits) {
    throw new BadRequestError(`This bonus could spend ${maxCredits} credits. Type that number to confirm it.`, {
      field: 'confirmMaxSpend',
      maxSpend: maxCredits,
      recipients,
    });
  }
  const set = {
    'pool.recipients': recipients,
    'pool.recipientsStaff': staff,
    'pool.maxCredits': maxCredits,
    'pool.confirmedMaxCredits': maxCredits,
  };
  return withTransaction(async () => {
    // Checked against `before`: a claim or edit committing meanwhile refuses this rather than confirming a stale figure.
    const after = await gearPromotionRepository.transition(id, [before.status], before.status, set, before);
    if (!after) throw new ConflictError('The bonus changed while this was being checked. Reload and try again.');
    const change = { before, after };
    await request.audit(change);
    return change;
  });
}

export type CeilingChange = { before: number | null; after: number | null };

/** Sets or clears (null) the campaign's per-person ceiling. Earlier earnings are never taken back. */
export async function setCampaignCeiling(ref: CampaignRef, perPersonMaxCredits: number | null): Promise<CeilingChange> {
  await loadCampaign(ref);
  const existing = await gearPromotionCampaignRepository.findByCampaign(ref);
  const before = existing?.perPersonMaxCredits ?? null;
  if (perPersonMaxCredits !== null) {
    const largest = Math.max(0, ...(await gearPromotionRepository.listByCampaign(ref)).map(creditsOf));
    if (perPersonMaxCredits < largest) {
      throw fieldError('perPersonMaxCredits', `Must be at least the largest bonus (${largest} credits).`);
    }
  }
  await gearPromotionCampaignRepository.setPerPersonMaxCredits(ref, perPersonMaxCredits);
  return { before, after: perPersonMaxCredits };
}

/** The `Staff` figures are the share of their total on a staff domain (claims: at claim time). */
export type GearPromotionStats = {
  recipients: number;
  recipientsStaff: number;
  clicks: number;
  claims: number;
  claimsStaff: number;
  queued: number;
  paidCredits: number;
  paidCreditsStaff: number;
  maxSpend: number;
  fullyClaimed: boolean;
};

export type GearPromotionAdminView = {
  id: string;
  key: string;
  campaignRef: CampaignRef;
  trigger: IGearPromotionDocument['trigger'];
  reward: IGearPromotionDocument['reward'];
  firstN: number | null;
  startsAt: string;
  endsAt: string;
  claimGraceDays: number;
  /** IANA zone Starts/Ends are shown in; a bonus saved before zones existed reads as DEFAULT_CAMPAIGN_TIME_ZONE. */
  timeZone: string;
  /** Ends plus claimGraceDays: the last moment a reader can claim. */
  claimBy: string;
  status: GearPromotionStatus;
  title: string | null;
  blurb: string | null;
  createdBy: string | null;
  activatedBy: string | null;
  createdAt: string;
  stats: GearPromotionStats;
};

export type CampaignPromotionsView = {
  campaignRef: CampaignRef;
  campaignName: string;
  bonuses: GearPromotionAdminView[];
  summary: {
    bonuses: number;
    active: number;
    drafts: number;
    recipients: number;
    /** Sum of every bonus's computed max spend. */
    totalMaxCredits: number;
    /** Same, over active and paused bonuses only. */
    activeMaxCredits: number;
    perPersonMaxCredits: number | null;
  };
  /** The actions a bonus can be attached to, for the action select. */
  actions: { action: string; gearKey: string }[];
};

const idOf = (promotion: IGearPromotionDocument) => String(promotion._id ?? promotion.id);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A started bonus whose spend or first-N limit is used up. */
function isFullyClaimed(promotion: Pick<IGearPromotionDocument, 'status' | 'pool' | 'granted'>): boolean {
  const maxSpend = promotion.pool.maxCredits ?? 0;
  const { maxClaims } = promotion.pool;
  return (
    promotion.status !== 'draft' &&
    ((maxSpend > 0 && promotion.granted.credits >= maxSpend) ||
      (maxClaims != null && promotion.granted.claims >= maxClaims))
  );
}

async function statsFor(
  promotion: IGearPromotionDocument,
  { recipients, staff }: { recipients: number; staff: number }
): Promise<GearPromotionStats> {
  const linkPattern = new RegExp(`[?&]gear=${escapeRegExp(encodeURIComponent(promotion.key))}(&|#|$)`);
  const [clicks, queued] = await Promise.all([
    emailSendAttemptRepository.countClickersOfLink(promotion.campaignRef.id, linkPattern),
    heldCreditRewardRepository.countHeldWithTransactionPrefix(gearPromoTxId(promotion.key, '')),
  ]);
  return {
    recipients,
    recipientsStaff: staff,
    clicks,
    claims: promotion.granted.claims,
    claimsStaff: promotion.granted.staffClaims ?? 0,
    queued,
    paidCredits: promotion.granted.credits,
    paidCreditsStaff: promotion.granted.staffCredits ?? 0,
    maxSpend: promotion.pool.maxCredits ?? 0,
    fullyClaimed: isFullyClaimed(promotion),
  };
}

const toAdminView = (promotion: IGearPromotionDocument, stats: GearPromotionStats): GearPromotionAdminView => ({
  id: idOf(promotion),
  key: promotion.key,
  campaignRef: { channel: promotion.campaignRef.channel, id: promotion.campaignRef.id },
  trigger: promotion.trigger,
  reward: promotion.reward,
  firstN: promotion.pool.maxClaims ?? null,
  startsAt: new Date(promotion.startsAt).toISOString(),
  endsAt: new Date(promotion.endsAt).toISOString(),
  claimGraceDays: promotion.claimGraceDays ?? DEFAULT_CLAIM_GRACE_DAYS,
  timeZone: promotion.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE,
  claimBy: promotionClaimBy(promotion).toISOString(),
  status: promotion.status,
  title: promotion.title ?? null,
  blurb: promotion.blurb ?? null,
  createdBy: promotion.createdBy ?? null,
  activatedBy: promotion.activatedBy ?? null,
  createdAt: new Date(promotion.createdAt).toISOString(),
  stats,
});

/**
 * A campaign's bonuses in creation order with their stats, and the totals the Reward section shows.
 * Recipients: the delivered count once the campaign is sent, else the estimate stored at the last write.
 */
export async function listCampaignPromotions(ref: CampaignRef): Promise<CampaignPromotionsView> {
  const campaign = await loadCampaign(ref);
  const [promotions, campaignRow, sent] = await Promise.all([
    gearPromotionRepository.listByCampaign(ref),
    gearPromotionCampaignRepository.findByCampaign(ref),
    emailSendAttemptRepository.hasDeliveredToRealRecipients(ref.id),
  ]);
  const delivered = sent
    ? await emailSendAttemptRepository.countDeliveredUsers(ref.id, configuredInternalStaffDomains())
    : null;
  const bonuses = await Promise.all(
    promotions.map(async promotion => {
      const { recipients, recipientsStaff } = promotion.pool;
      const audience = delivered ?? { recipients: recipients ?? 0, staff: recipientsStaff ?? 0 };
      return toAdminView(promotion, await statsFor(promotion, audience));
    })
  );
  const live = bonuses.filter(bonus => bonus.status === 'active' || bonus.status === 'paused');
  const sum = (list: GearPromotionAdminView[]) => list.reduce((total, bonus) => total + bonus.stats.maxSpend, 0);
  return {
    campaignRef: ref,
    campaignName: campaign.name,
    bonuses,
    summary: {
      bonuses: bonuses.length,
      active: bonuses.filter(bonus => bonus.status === 'active').length,
      drafts: bonuses.filter(bonus => bonus.status === 'draft').length,
      recipients: delivered?.recipients ?? Math.max(0, ...bonuses.map(bonus => bonus.stats.recipients)),
      totalMaxCredits: sum(bonuses),
      activeMaxCredits: sum(live),
      perPersonMaxCredits: campaignRow?.perPersonMaxCredits ?? null,
    },
    actions: promotionActionEntries().map(({ action, gearKey }) => ({ action, gearKey })),
  };
}

/** At most this many bonuses in the cross-campaign list; older ones stay reachable from their campaign. */
export const PROMOTION_LIST_LIMIT = 200;

export type PromotionListRow = {
  id: string;
  key: string;
  title: string | null;
  action: string;
  campaignRef: CampaignRef;
  /** Null when the campaign was deleted after the bonus was made. */
  campaignName: string | null;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  claimBy: string;
  status: GearPromotionStatus;
  firstN: number | null;
  claims: number;
  paidCredits: number;
  maxSpend: number;
  fullyClaimed: boolean;
};

/**
 * Every bonus on a channel, newest window first, with what the Manage Gears list shows. Reads only the
 * promotion documents and the campaign names: no click or queue counts, which cost a query per bonus.
 */
export async function listChannelPromotions(channel: CampaignRef['channel']): Promise<PromotionListRow[]> {
  const promotions = await gearPromotionRepository.listByChannel(channel, PROMOTION_LIST_LIMIT);
  // An id that is not an ObjectId cannot name an EmailJob; querying it would fail the whole list.
  const campaignIds = [...new Set(promotions.map(promotion => promotion.campaignRef.id))].filter(id =>
    OBJECT_ID_PATTERN.test(id)
  );
  const jobs = campaignIds.length ? await emailJobRepository.find({ _id: { $in: campaignIds } }, { name: 1 }) : [];
  const names = new Map(jobs.map(job => [String(job._id ?? job.id), job.name]));
  return promotions.map(promotion => ({
    id: idOf(promotion),
    key: promotion.key,
    title: promotion.title ?? null,
    action: promotion.trigger.action,
    campaignRef: promotion.campaignRef,
    campaignName: names.get(promotion.campaignRef.id) ?? null,
    startsAt: new Date(promotion.startsAt).toISOString(),
    endsAt: new Date(promotion.endsAt).toISOString(),
    timeZone: promotion.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE,
    claimBy: promotionClaimBy(promotion).toISOString(),
    status: promotion.status,
    firstN: promotion.pool.maxClaims ?? null,
    claims: promotion.granted.claims,
    paidCredits: promotion.granted.credits,
    maxSpend: promotion.pool.maxCredits ?? 0,
    fullyClaimed: isFullyClaimed(promotion),
  }));
}

/** The before/after of the fields an admin can change, for the audit entry. */
export function promotionChanges(change: PromotionChange): { field: string; before: unknown; after: unknown }[] {
  const pick = (promotion: IGearPromotionDocument) => ({
    key: promotion.key,
    trigger: promotion.trigger,
    reward: promotion.reward,
    firstN: promotion.pool.maxClaims ?? null,
    maxSpend: promotion.pool.maxCredits ?? null,
    startsAt: new Date(promotion.startsAt).toISOString(),
    endsAt: new Date(promotion.endsAt).toISOString(),
    claimGraceDays: promotion.claimGraceDays ?? DEFAULT_CLAIM_GRACE_DAYS,
    timeZone: promotion.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE,
    status: promotion.status,
    title: promotion.title ?? null,
    blurb: promotion.blurb ?? null,
  });
  const before = pick(change.before);
  const after = pick(change.after);
  return (Object.keys(after) as (keyof typeof after)[])
    .filter(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
    .map(field => ({ field, before: before[field], after: after[field] }));
}
