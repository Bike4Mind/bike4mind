import {
  getQuestErrorCode,
  insufficientCreditsError,
  resolveScheduledWorkPayer,
  usdToCredits,
  type IDataLakeDocument,
  type IDataLakeResearchConfigDocument,
  type IDataLakeResearchConfigRepository,
  type IDataLakeResearchRunDocument,
  type IDataLakeResearchRunRepository,
  type IOrganizationRepository,
  type ISpendFreezeRepository,
  type IUserRepository,
  type ResearchRunTrigger,
  type ResearchScheduleSkipReason,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/utils';
import { areCreditsEnforced } from '../billing/isOperationalBillingEnabled';
import { researchRunChange, researchSchedulePausedChange } from '../dataLakeService/diffLakeConfig';
import type { LakeGrant, ManageActor } from '../dataLakeService/manageRule';
import {
  recordLakeConfigChange,
  type LakeConfigAuditAdapters,
  type LakeConfigAuditLakeRef,
} from '../dataLakeService/recordLakeConfigChange';
import { assertSpendNotFrozen } from '../spendFreezeService/assertSpendNotFrozen';
import { aiAccessDeniedMessage } from '../userService/accountState';
import { isPlatformLake } from '../dataLakeService/assertLakeAccess';
import { RESEARCH_SCHEDULE_OWNER_LEFT_MESSAGE } from './researchAccounts';
import { assertPlatformResearchBudget, isPlatformBudgetExhaustedError } from './researchBudget';
import { normalizeResearchLevers } from './researchLevers';

/**
 * Turn a saved configuration into a queued run (#1682). The API calls this, then sends the message;
 * the row exists first so a user who clicked Run sees a run immediately rather than after a worker
 * picks the message up.
 *
 * The research scheduler (`runDueResearchSchedules`) calls exactly this too, with a `periodic`
 * starter. That is the whole reason the configuration is a saved object.
 */

/** Who started the run: a person pressing Run, or the scheduler with nobody behind it. */
export type ResearchRunStarter =
  | {
      trigger: 'on_demand';
      actor: ManageActor;
      grants: readonly LakeGrant[];
      apiKeyId?: string | null;
      /** The account the lake's owner selected for this run (null = their own credits). Absent bills their saved payer. */
      payerOrganizationId?: string | null;
    }
  | { trigger: 'periodic' };

type ResearchRunRefusalReason = Exclude<
  ResearchScheduleSkipReason,
  'review_backlog' | 'lake_inactive' | 'insufficient_credits' | 'spend_frozen' | 'platform_budget_exhausted'
>;

/**
 * A spend rail refused the start. Tagged so the scheduler can record WHICH rail as a skip reason
 * and retry soon, instead of treating a busy lake as a failed schedule. Still a 400 to the route.
 *
 * A tagged BadRequestError rather than a subclass on purpose: `class ... extends BadRequestError`
 * evaluates the utils export when this module loads, which breaks every suite that imports the
 * services barrel under a partial `@bike4mind/utils` mock.
 */
export type ResearchRunRefusedError = BadRequestError & { reason: ResearchRunRefusalReason };

const REFUSAL_REASONS: ReadonlySet<unknown> = new Set<ResearchRunRefusalReason>([
  'run_in_progress',
  'daily_cap',
  'schedule_paused',
]);

const researchRunRefused = (message: string, reason: ResearchRunRefusalReason): ResearchRunRefusedError =>
  Object.assign(new BadRequestError(message), { reason });

export function isResearchRunRefusal(error: unknown): error is ResearchRunRefusedError {
  return error instanceof BadRequestError && 'reason' in error && REFUSAL_REASONS.has(error.reason);
}

/**
 * The credit pre-flight's refusal, recognized apart from the rails above because it is a 422
 * `insufficient_credits` - the classifier the web UI's Add Credits CTA keys on - rather than one of
 * this module's own 400 rails. The scheduler treats it as a skip like any other refusal: a broke
 * owner clears, so a retry on the next tick is right and a `failed` tick is not.
 */
export function isResearchRunCreditRefusal(error: unknown): boolean {
  return getQuestErrorCode(error) === 'insufficient_credits';
}

/** The platform lake's budget refusal: a 422 `platform_budget_exhausted`, a skipped scheduler tick like the credit refusal. */
export function isResearchRunBudgetRefusal(error: unknown): boolean {
  return isPlatformBudgetExhaustedError(error);
}

export interface StartResearchRunAdapters extends LakeConfigAuditAdapters {
  db: LakeConfigAuditAdapters['db'] & {
    dataLakeResearchConfigs: Pick<
      IDataLakeResearchConfigRepository,
      'findByIdInLake' | 'recordRunStarted' | 'pauseSchedule'
    >;
    dataLakeResearchRuns: Pick<
      IDataLakeResearchRunRepository,
      'createRun' | 'countActiveByLake' | 'countStartedSince' | 'findActiveRunTrigger' | 'listBudgetLedgerRows'
    >;
    // REQUIRED - see the matching note on ResearchConfigAdapters.
    lakeConfigChangeEvents: NonNullable<LakeConfigAuditAdapters['db']['lakeConfigChangeEvents']>;
    // REQUIRED, not optional: the balance pre-flight cannot run without them, and a caller that
    // omitted them would silently regain the "spend with no balance behind it" behaviour this gate
    // exists to close. `adminSettings` is already wired by `lakeConfigAuditDb` on both real paths.
    adminSettings: NonNullable<LakeConfigAuditAdapters['db']['adminSettings']>;
    users: Pick<IUserRepository, 'findById'>;
    organizations: Pick<IOrganizationRepository, 'findById' | 'findMembershipOrgIds'>;
    // REQUIRED for the same reason as the two above: the owner's spend freeze is read here.
    spendFreezes: Pick<ISpendFreezeRepository, 'findActiveForSubject'>;
  };
  now?: () => Date;
}

/**
 * How many manual runs, and separately how many scheduled runs, one lake may start per day. A spend
 * rail rather than an abuse control - the manage gate already decides who may start one at all - so
 * it is generous, and it is per LAKE rather than per user because the money a run spends is charged against the lake's owner, not its starter.
 */
export const RESEARCH_RUNS_PER_LAKE_PER_DAY = 25;

const DAY_MS = 24 * 60 * 60 * 1000;

const MANUAL_TRIGGERS: readonly ResearchRunTrigger[] = ['on_demand'];
const SCHEDULED_TRIGGERS: readonly ResearchRunTrigger[] = ['periodic', 'scheduled'];

export const SCHEDULED_RUN_IN_PROGRESS_MESSAGE = 'A scheduled run is in progress. Run now again when it finishes.';

/**
 * Refuse to start a run the lake owner cannot pay for. The per-run ceiling bounds ONE run; this is
 * what bounds them across runs, and it is the rail the per-lake daily caps deliberately do not
 * substitute for ($125/day per lake at the $5 ceiling).
 *
 * The ceiling, not the expected spend, is what has to be covered: a run may legitimately spend its
 * whole ceiling, and `executeResearchRun` only stops once `spentMicroUsd` reaches it.
 *
 * Keys off `enforceCredits` alone, the same switch the settlement (`recordOperationalUsage` with
 * `forceCreditBilling`, from `runLakeResearch`) keys off - a deployment that does not meter credits
 * must not start refusing research, or the pre-flight would reject work it never charges. This is
 * why it cannot be the settings-free `assertOwnerHasCredits` the embed path uses.
 *
 * A CHECK, not a reservation, the same gap every check-then-charge pre-flight in this codebase
 * accepts: settlement moves the balance itself (once per run, for the ACTUAL spend), so reserving
 * the ceiling here would double-charge and would need refunding on an early cancel.
 *
 * The holder lookups are deliberately NOT caught: every read before this
 * one already fails the start closed, and starting a run whose balance could not be read is exactly
 * the unbilled spend this gate exists to prevent.
 */
async function assertResearchRunAffordable(
  owner: Awaited<ReturnType<IUserRepository['findById']>>,
  payerOrganizationId: string | null,
  costCeilingMicroUsd: number,
  { db }: Pick<StartResearchRunAdapters, 'db'>
): Promise<void> {
  // No logger: this path's logger is the narrower LakeConfigAuditLogger, and the settings read only
  // uses the logger for its own cache diagnostics.
  const settings = { adminSettings: db.adminSettings };
  if (!(await areCreditsEnforced(settings))) return;

  if (!owner) {
    // No owner means nothing can be billed (runLakeResearch drops the spend the same way), so the
    // run must not start rather than spend with no balance behind it.
    throw insufficientCreditsError('This data lake has no owner able to pay for a research run');
  }

  // The SAME holder the settlement charges: the payer stored on the run row. An organization that cannot be
  // read refuses the run, because falling back to the owner would bill the wrong account.
  const organization = payerOrganizationId ? await db.organizations.findById(payerOrganizationId) : null;
  if (payerOrganizationId && !organization) {
    throw insufficientCreditsError('The organization that pays for this research run is no longer available');
  }
  const holder = organization ?? owner;

  // Deterministic round-up, never the stochastic settlement rounding: eligibility must not turn on a
  // coin flip. The ceiling floors at 1 micro-USD (normalizeResearchLevers), so this is at least the
  // 1-credit floor `usdToCredits` guarantees.
  const requiredCredits = usdToCredits(costCeilingMicroUsd / 1_000_000);
  const balance = holder.currentCredits ?? 0;
  if (balance < requiredCredits) {
    throw insufficientCreditsError(
      organization
        ? `The organization that pays for this data lake's research does not have enough credits for a research run. It has ${Math.floor(balance)} credits and this run can spend up to ${requiredCredits}.`
        : `This data lake's owner does not have enough credits for a research run. They have ${Math.floor(balance)} credits and this run can spend up to ${requiredCredits}.`
    );
  }
}

/** Backstop for a membership that ended without pausing the owner's schedules. Nobody is behind it. */
async function pauseForOwnerLeft(
  config: IDataLakeResearchConfigDocument,
  lake: LakeConfigAuditLakeRef,
  { db, logger }: Pick<StartResearchRunAdapters, 'db' | 'logger'>
): Promise<void> {
  await db.dataLakeResearchConfigs.pauseSchedule(config.id, lake.id);
  await recordLakeConfigChange(
    {
      actor: { userId: '', isAdmin: false, administeredOrgIds: [] },
      manageRung: 'system',
      lake,
      action: 'update-research-config',
      target: { kind: 'researchConfig', id: config.id },
      changes: [researchSchedulePausedChange(config.name, true)],
    },
    { db, logger }
  );
}

export async function startResearchRun(
  configId: string,
  lake: LakeConfigAuditLakeRef & Pick<IDataLakeDocument, 'researchBudgetMonthlyUsd'>,
  starter: ResearchRunStarter,
  { db, logger, now = () => new Date() }: StartResearchRunAdapters
): Promise<IDataLakeResearchRunDocument> {
  const dataLakeId = lake.id;
  const config = await db.dataLakeResearchConfigs.findByIdInLake(configId, dataLakeId);
  if (!config) throw new NotFoundError('Research configuration not found');

  // The claim returns the pre-update snapshot, so a pause that landed after the claim is only
  // visible on this fresh read.
  if (starter.trigger === 'periodic' && config.schedulePaused === true) {
    throw researchRunRefused('This research schedule is paused', 'schedule_paused');
  }

  // One at a time per lake. Checked before the daily cap because it is the guard whose message is
  // the clearer of the two.
  //
  // Read-then-write, and knowingly so: there is no partial-unique index behind it and no
  // compare-and-set, so two POSTs racing (two tabs, a client retry, a proxy replay) can both read
  // zero and both insert. The daily cap and the 20-config cap are racy the same way. What bounds
  // the damage is that each run carries its own cost ceiling, so a lost race costs one extra
  // ceiling rather than an unbounded amount - this is a spend rail, not a mutual exclusion
  // primitive, and `claimForExecution` is where correctness actually lives.
  const active = await db.dataLakeResearchRuns.countActiveByLake(dataLakeId);
  if (active > 0) {
    const activeTrigger =
      starter.trigger === 'on_demand' ? await db.dataLakeResearchRuns.findActiveRunTrigger(dataLakeId) : null;
    throw researchRunRefused(
      activeTrigger && activeTrigger !== 'on_demand'
        ? SCHEDULED_RUN_IN_PROGRESS_MESSAGE
        : 'A research run is already in progress for this data lake',
      'run_in_progress'
    );
  }

  // Manual and scheduled runs are counted apart so a busy schedule never uses up Run now's budget.
  const startedAt = now();
  const scheduled = starter.trigger !== 'on_demand';
  const started = await db.dataLakeResearchRuns.countStartedSince(
    dataLakeId,
    new Date(startedAt.getTime() - DAY_MS),
    scheduled ? SCHEDULED_TRIGGERS : MANUAL_TRIGGERS
  );
  if (started >= RESEARCH_RUNS_PER_LAKE_PER_DAY) {
    // "in the last 24 hours", not "today": the window is rolling (see DAY_MS), so a manager
    // refused at 10am because of a 3pm burst yesterday can act on the former and not the latter.
    throw researchRunRefused(
      `This data lake has already started ${RESEARCH_RUNS_PER_LAKE_PER_DAY} ${scheduled ? 'scheduled' : 'manual'} research runs in the last 24 hours`,
      'daily_cap'
    );
  }

  // Normalized ONCE: this snapshot is what the loop executes AND what the pre-flight below prices,
  // so a second call could only let the two disagree.
  //
  // Re-normalized at START, not copied raw: this snapshot is what the loop executes and what the
  // run reports it ran with, so it has to be the post-clamp values or the two would disagree for
  // any config stored before a bound tightened.
  const levers = normalizeResearchLevers(config);

  // Last of the three rails, so the two cheap common mistakes (a double-clicked Run, a burst) keep
  // their clearer messages, and before the row is written so a refusal leaves no run behind.
  let payerOrganizationId: string | null | undefined;
  if (isPlatformLake(lake)) {
    // The platform pays and nobody is debited, so the creator's account state is not read at all:
    // the monthly budget is the only spend rail.
    await assertPlatformResearchBudget(lake, levers.costCeilingMicroUsd, {
      db: { dataLakeResearchRuns: db.dataLakeResearchRuns, adminSettings: db.adminSettings },
      now,
    });
  } else {
    const owner = await db.users.findById(lake.createdByUserId);
    // The owner pays, so a blocked owner refuses the run whoever starts it, and whether or not credits are enforced.
    if (owner && aiAccessDeniedMessage(owner)) {
      throw new ForbiddenError("This data lake's owner account cannot run research. Please contact support.");
    }
    // The owner pays, so it is the owner's freeze that counts, with credits enforced or not. A lake with
    // no owner has nobody to freeze; the balance pre-flight below refuses it when credits are enforced.
    if (owner) {
      const payer = resolveScheduledWorkPayer(
        starter.trigger === 'periodic' ? config : { payerOrganizationId: starter.payerOrganizationId },
        owner,
        await db.organizations.findMembershipOrgIds(owner.id)
      );
      if (payer.status === 'owner_left') {
        if (starter.trigger === 'on_demand') {
          throw new BadRequestError('The selected organization cannot pay for this run: you do not belong to it');
        }
        await pauseForOwnerLeft(config, lake, { db, logger });
        throw researchRunRefused(RESEARCH_SCHEDULE_OWNER_LEFT_MESSAGE, 'schedule_paused');
      }
      payerOrganizationId = payer.organizationId;
      await assertSpendNotFrozen({ userId: owner.id, organizationId: payerOrganizationId }, { db });
    }
    await assertResearchRunAffordable(owner, payerOrganizationId ?? null, levers.costCeilingMicroUsd, { db });
  }

  const run = await db.dataLakeResearchRuns.createRun({
    dataLakeId,
    configId,
    levers,
    // How THIS run started, not the config's trigger: Run now on a scheduled config is still on-demand.
    trigger: starter.trigger,
    startedByUserId: starter.trigger === 'on_demand' ? starter.actor.userId : null,
    apiKeyId: starter.trigger === 'on_demand' ? (starter.apiKeyId ?? null) : null,
    ...(payerOrganizationId !== undefined && { payerOrganizationId }),
    startedAt: null,
    completedAt: null,
  });

  // After the run row exists, so a failure here costs a stale "last run" timestamp rather than a
  // run the user started and cannot see. Best-effort inside the repository for the same reason.
  await db.dataLakeResearchConfigs.recordRunStarted(configId, startedAt);

  // `grants` comes from the caller's own gate (assertLakeResearchManage), not re-fetched here -
  // the gate and the recorded manage rung must agree on the same grant set, the same reasoning
  // reviewDataLakeProposal's resolveReviewable applies to its own reused grants. A periodic start has
  // no caller and no gate behind it, so it records under the `system` rung instead, the same as
  // `recordResearchRunOutcome`'s own periodic-safe path.
  await recordLakeConfigChange(
    {
      ...(starter.trigger === 'on_demand'
        ? { actor: starter.actor, grants: starter.grants }
        : { actor: { userId: '', isAdmin: false, administeredOrgIds: [] }, manageRung: 'system' as const }),
      lake,
      action: 'start-research-run',
      // The QUERY, not the config's name: `recordResearchRunOutcome` (the matching outcome event,
      // recorded later from the background executor) only has the run's own levers snapshot to work
      // from, never the config document - using the same identifier here is what lets a reader match
      // a `start-research-run` row to the `complete-research-run` row it belongs to. Read from
      // `run.levers` (the normalized snapshot just created above), not `config.query` directly, so
      // the two rows are guaranteed to agree even for a config saved before a normalization change.
      // `run.id` disambiguates two runs of the same config with an unedited (so identical) query.
      changes: [researchRunChange(run.levers.query, 'started', run.id)],
    },
    { db, logger }
  );

  return run;
}
