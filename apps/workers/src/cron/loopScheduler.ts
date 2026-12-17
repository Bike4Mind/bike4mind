import { Context } from 'aws-lambda';
import { randomUUID } from 'crypto';
import {
  ACTIVE_AGENT_EXECUTION_STATUSES,
  activeLaneCount,
  desktopStagesOf,
  isDesktopOnlyLoop,
  loopMaxConcurrent,
  loopRunModel,
  nextUtcMidnight,
  stageConfigOf,
  type ILoop,
  type ILoopEvent,
  type IWorkItem,
  type LoopRunOutcome,
  type WorkItemPatch,
  type WorkItemPriority,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  agentExecutionRepository,
  connectDB,
  loopDirectiveRepository,
  loopEventRepository,
  loopRepository,
  workItemRepository,
  type IAgentExecution,
  type IPendingGate,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { creditService } from '@bike4mind/services';
import { Config } from '@bike4mind/server-utils/utils/config';
import { HEADLESS_CONNECTION_ID } from '@bike4mind/server-utils/utils/headlessConnection';
import { startAgentExecution } from '@bike4mind/server-utils/utils/startAgentExecution';
import { STALE_ACTIVE_MS } from '@bike4mind/server-utils/utils/executionLimits';
import { toCallerSafeError } from '@bike4mind/server-utils/utils/loadAgentExecutionTrace';
import {
  advancePatch,
  makeDueIfReady,
  ticketRunLimit,
  unsureEventFields,
  unsureReason,
  UNSURE_PREFIX,
} from '@bike4mind/server-utils/utils/loopTickets';
import { Resource } from 'sst';
import {
  budgetBelowRunReason,
  canPayAgain,
  iterationPrice,
  laneCreditCap,
  loopAdmission,
  loopLaneLimits,
  p2RunsLeft,
  PRIORITIES_OVER_P2_CAP,
  userLoopsBudgetHolds,
} from '@bike4mind/server-utils/utils/loopBudget';
import { pushLoopChanged } from '@bike4mind/server-utils/utils/loopDispatch';
import { fireStageTriggers } from '@bike4mind/server-utils/utils/loopHandoff';
import { nextIntervalRunAt } from '@bike4mind/server-utils/utils/loopValidation';
import { releaseExpiredRunnerLeases } from '@bike4mind/server-utils/utils/loopRunner';
import {
  buildLoopQuery,
  buildTriageQuery,
  LOOP_PROMPT_ANSWERS,
  LOOP_PROMPT_DIRECTIVES,
  LOOP_PROMPT_REFLECTIONS,
  parseLoopMemory,
  renderLoopStageSkills,
} from '@bike4mind/server-utils/utils/loopMemory';
import { syncLoopNotices, USER_BUDGET_PAUSE_REASON } from './loopNotices';
import {
  backoffMinutes,
  idleAlarmCandidate,
  longRunThresholdMs,
  LOOP_IDLE_ALARM_FLOOR_MIN,
  LOOP_LONG_RUN_FLOOR_MS,
  LOOP_LONG_RUN_MIN_SAMPLES,
  median,
} from '@bike4mind/common/loops';
import { registerOrgAlertObserver } from '@bike4mind/server-utils/organizations/registerOrgAlertObserver';

// Loop runs debit org credit pools, which can cross an org's alert thresholds.
registerOrgAlertObserver();

export {
  backoffMinutes,
  idleAlarmCandidate,
  idleAlarmThresholdMin,
  longRunThresholdMs,
  LOOP_IDLE_ALARM_FLOOR_MIN,
  LOOP_IDLE_ALARM_INTERVALS,
  LOOP_LONG_RUN_FACTOR,
  LOOP_LONG_RUN_FLOOR_MS,
  MAX_BACKOFF_FACTOR,
  median,
} from '@bike4mind/common/loops';

/** Claim lease; covers one lane's dispatch, after which `activeExecutionIds` keeps the loop within its lane limit. */
export const LOOP_LEASE_MS = 5 * 60 * 1000;
export const MAX_DISPATCH_PER_TICK = 25;
/** Non-credit failures in a row before a loop stops at `error`. */
export const MAX_CONSECUTIVE_FAILURES = 3;
/** Resumed unsure runs folded per tick; the rest wait for the next one. */
export const MAX_RESUMED_FOLDS_PER_TICK = 100;
/** Due loops claimed per tick, started or not (a deferred or paused loop does not use a run slot). */
export const MAX_CLAIMS_PER_TICK = 100;
/** Tickets parked on dependencies reopened per tick across all users; the rest wait for later ticks. */
export const MAX_REOPENS_PER_TICK = 200;
const LOOP_LONG_RUN_SAMPLE = 5;
/**
 * Loops or tickets each liveness sweep reads per tick, oldest first; the rest wait for later ticks.
 * 100+ long-held in_progress tickets (desktop runs, long cloud runs) would starve the stranded sweep; page past
 * them if that ever happens.
 */
export const MAX_LIVENESS_SWEEP = 100;
/** Untriaged tickets one triage run is shown, oldest first; the rest go to the next triage run. */
export const LOOP_TRIAGE_BATCH = 20;
/** The p2 tickets the cap demotes per loop per tick; the rest wait for later ticks. */
export const MAX_DEMOTES_PER_LOOP_TICK = 50;
/** Auto-paused loops of each kind (budget, credits) checked for resume per tick; the rest wait for later ticks. */
export const MAX_AUTO_RESUME_CHECKS = 100;

const MINUTE_MS = 60 * 1000;
export const BUDGET_PAUSE_REASON = 'Daily budget reached; resumes 00:00 UTC';
export { USER_BUDGET_PAUSE_REASON };
export { TICKET_RUNS_PER_STAGE, ticketRunLimit } from '@bike4mind/server-utils/utils/loopTickets';
export { pacedAllowance, pacedReadyAt, runCreditCap } from '@bike4mind/server-utils/utils/loopBudget';
export { LOOP_PROMPT_ANSWERS, LOOP_PROMPT_DIRECTIVES } from '@bike4mind/server-utils/utils/loopMemory';

/**
 * Loop scheduler (5-minute cron). Each tick first folds finished runs back into their
 * loops (and resumed unsure runs back into their tickets), then claims due `live` loops
 * and dispatches each as a headless agent execution.
 * Completion is observed here, by polling the execution doc, the same pull-based approach as
 * QuestMaster v5's reconcileQuestNodes. Events (a ticket moved, a run ended, Run now) also start
 * a loop within seconds through `dispatchLoopNow`; the tick is the sweep for whatever they miss.
 */
export async function handler(_event: never, context: Context) {
  const logger = new Logger().withMetadata({
    requestId: context.awsRequestId ?? randomUUID(),
    functionName: context.functionName,
    stage: Resource.App.stage,
  });

  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), logger);
  await runLoopSchedulerTick(new Date(), logger, () => context.getRemainingTimeInMillis());
}

/**
 * Lambda time left below which no further lane is opened: a timeout between startAgentExecution and markDispatched
 * would leave a run the loop does not track, which a later dispatch duplicates.
 */
export const DISPATCH_TIME_MARGIN_MS = 20_000;
/** Lambda time left below which the trailing idle-alarm and notice sweeps wait for the next tick. */
export const SWEEP_TIME_MARGIN_MS = 10_000;

/** Lambda time left, in ms; absent outside a Lambda (tests, scripts). */
export type RemainingTime = () => number;

export async function runLoopSchedulerTick(now: Date, logger: Logger, remainingMs?: RemainingTime): Promise<void> {
  if ((await adminSettingsRepository.getSettingsValue('EnableLoops')) !== true) {
    logger.info('[Loops] EnableLoops is off; skipping tick');
    return;
  }

  // First, so a ticket whose desktop runner died is open again before this tick's folds and claims.
  await releaseExpiredRunnerLeases(now, logger).catch(error =>
    logger.error('[Loops] Desktop lease sweep failed', error as Error)
  );

  for (const loop of await loopRepository.listAutoPaused(now, MAX_AUTO_RESUME_CHECKS)) {
    try {
      if (await resumeIfDue(loop, now)) await pushLoopChanged(loop.userId, loop.id, logger);
    } catch (error) {
      logger.error(`[Loops] Failed to auto-resume loop ${loop.id}`, error as Error);
    }
  }

  // Oldest first and still-running resumed runs are skipped unfolded, so 100+ of those across all
  // users would hold back newer folds; page past skipped events if that ever happens.
  for (const event of await loopEventRepository.listResumedUnfolded(MAX_RESUMED_FOLDS_PER_TICK)) {
    try {
      if (await foldResumedRun(event, now)) await pushLoopChanged(event.userId, event.loopId, logger);
    } catch (error) {
      logger.error(`[Loops] Failed to fold resumed run ${event.executionId}`, error as Error);
    }
  }

  for (const loop of await loopRepository.listInFlight()) {
    try {
      await reconcileLoop(loop, now);
    } catch (error) {
      logger.error(`[Loops] Failed to reconcile loop ${loop.id}`, error as Error);
    }
    // Pushes every in-flight loop each tick, folded or not (at most LoopsMaxActiveRuns cloud runs
    // plus desktop runs, one small refetch each per open page); have reconcileLoop report a fold if it matters.
    await pushLoopChanged(loop.userId, loop.id, logger);
  }

  // Before dispatch, so a reopened ticket at the top of its loop runs this tick.
  await reopenParkedTickets(now, logger).catch(error => logger.error('[Loops] Reopen sweep failed', error as Error));
  await recoverStrandedTickets(now, logger).catch(error =>
    logger.error('[Loops] Stranded ticket sweep failed', error as Error)
  );

  // Capacity holds are recomputed every tick: only loops a run cap kept out of this tick carry one.
  await loopRepository
    .clearCapacityHolds()
    .catch(error => logger.error('[Loops] Clearing capacity holds failed', error as Error));
  const { maxActiveRuns, lanesPerUser } = await loopLaneLimits();
  const allowance = Math.min(MAX_DISPATCH_PER_TICK, maxActiveRuns - (await loopRepository.countInFlight()));
  const { skipped, capped } =
    allowance > 0
      ? await dispatchDue(now, allowance, lanesPerUser, logger, allowance, remainingMs)
      : { skipped: [], capped: true };
  if (capped) {
    await loopRepository
      .setCapacityHolds(now, skipped)
      .catch(error => logger.error('[Loops] Setting capacity holds failed', error as Error));
  }

  // After the capacity holds, which it reads.
  await raiseIdleAlarms(now, logger, remainingMs).catch(error =>
    logger.error('[Loops] Idle alarm sweep failed', error as Error)
  );

  // Last, so notices reflect this tick's state changes.
  if (remainingMs && remainingMs() < SWEEP_TIME_MARGIN_MS) {
    logger.warn('[Loops] Little Lambda time left; notice sync waits for the next tick');
    return;
  }
  await syncLoopNotices(logger).catch(error => logger.error('[Loops] Notice sync failed', error as Error));
}

/**
 * Event-driven dispatch, from the loop dispatch queue (apps/workers/src/queueHandlers/loopDispatch.ts): folds
 * the loop's finished run, then fills free run slots one at a time through the tick's own `dispatchDue`, until
 * this loop has no free lane or ready ticket left, or the cap is reached. Each claim takes the longest-due loop,
 * so a run that frees a slot does not hand it straight back to its own loop, and a loop that went due silently
 * (its interval) does not keep this one waiting for the tick while slots are free. The claim's lease is the only
 * gate, so the tick and any number of events never start one loop twice. A no-op when nothing is due.
 */
export async function dispatchLoopNow(
  loopId: string,
  now: Date,
  logger: Logger,
  remainingMs?: RemainingTime
): Promise<void> {
  if ((await adminSettingsRepository.getSettingsValue('EnableLoops')) !== true) return;
  const loop = await loopRepository.findById(loopId);
  if (!loop) return;

  let folded = false;
  if (activeLaneCount(loop) > 0) {
    try {
      await reconcileLoop(loop, now);
    } catch (error) {
      logger.error(`[Loops] Failed to reconcile loop ${loop.id}`, error as Error);
    }
    const after = await loopRepository.findById(loopId);
    folded = !after || activeLaneCount(after) < activeLaneCount(loop);
  }

  // Count-then-claim is not atomic, so concurrent events and the tick can overshoot the cap by the
  // consumer's concurrency (infra/cron.ts, loopDispatchQueue); an atomic in-flight counter is the upgrade.
  const { maxActiveRuns, lanesPerUser } = await loopLaneLimits();
  const claimed: string[] = [];
  const skipped: string[] = [];
  let serverFull = false;
  let done = false;
  for (let i = 0; i < maxActiveRuns && !done; i++) {
    const inFlight = await loopRepository.countInFlight();
    if (inFlight >= maxActiveRuns) {
      serverFull = true;
      break;
    }
    // The room left, as on the tick, so a multi-lane loop's budget splits across the lanes it opens.
    const room = Math.min(MAX_DISPATCH_PER_TICK, maxActiveRuns - inFlight);
    const result = await dispatchDue(now, 1, lanesPerUser, logger, room, remainingMs);
    claimed.push(...result.claimed);
    skipped.push(...result.skipped);
    // Nothing started: nothing else is startable now.
    if (!result.capped) break;
    // A loop left due with a free lane and another ready ticket fills it in this call, as on the tick.
    done = result.claimed.includes(loopId) && !result.again.includes(loopId);
  }

  // dispatchDue already pushed for every loop it claimed, and held it on the owner's lane limit if that was full.
  // A loop that opened a lane but still has a free one is held on the server cap below, as on the tick.
  if (claimed.includes(loopId) && !serverFull) return;
  const held = await holdUnstarted(loopId, serverFull, skipped, now);
  if (folded || held) await pushLoopChanged(loop.userId, loop.id, logger);
}

/**
 * Shows why an event could not start a due loop, so it does not look stuck until the next tick: its own lanes
 * are full (`loop`), else the server-wide cap (the tick's own `setCapacityHolds`, which skips leased loops).
 */
async function holdUnstarted(loopId: string, serverFull: boolean, skipped: string[], now: Date): Promise<boolean> {
  const loop = await loopRepository.findById(loopId);
  if (!loop || loop.status !== 'live' || !loop.nextRunAt || new Date(loop.nextRunAt) > now) return false;
  const lanes = loopMaxConcurrent(loop);
  // A one-lane loop shows its running run instead, as markDispatched does.
  if (lanes > 1 && activeLaneCount(loop) >= lanes) {
    await loopRepository.holdForCapacity(loop.id, 'loop', now);
    return true;
  }
  if (!serverFull) return false;
  await loopRepository.setCapacityHolds(now, skipped);
  return true;
}

/** Reopens tickets whose `blockedOn` condition now holds, and makes their loops due. Never touches a plain block. */
async function reopenParkedTickets(now: Date, logger: Logger): Promise<void> {
  const reopened = await workItemRepository.reopenSatisfiedBlocks(MAX_REOPENS_PER_TICK);
  const loopIds = [...new Set(reopened.map(ticket => ticket.loopId!))];
  if (loopIds.length === 0) return;
  for (const loop of await loopRepository.find({ _id: { $in: loopIds } })) {
    try {
      // An epic closes in its loop's last stage, which a stage trigger may listen on.
      for (const epic of reopened.filter(ticket => ticket.loopId === loop.id && ticket.status === 'closed')) {
        await fireStageTriggers({ userId: loop.userId, ticket: epic, loop, logger });
      }
      await makeDueIfReady(loop, now);
    } catch (error) {
      logger.error(`[Loops] Failed to make loop ${loop.id} due after a reopen`, error as Error);
    }
  }
}

/**
 * Opens up to `allowance` lanes on due loops, round-robin by owner: each pass opens at most one lane per user,
 * so one user's many due loops or lanes cannot keep another user's loop out of the tick. A loop left due with a
 * free lane may be claimed again in a later pass. A loop that opened nothing (deferred, paused, held, lease
 * released) is skipped for the rest of the tick so it is not re-claimed in a hot loop; `skipped` lists those,
 * `claimed` every loop claimed, and `again` those left due with a free lane. `room` is the run slots the lane
 * credit split may assume (defaults to `allowance`).
 */
async function dispatchDue(
  now: Date,
  allowance: number,
  lanesPerUser: number,
  logger: Logger,
  room = allowance,
  remainingMs?: RemainingTime
): Promise<{ claimed: string[]; skipped: string[]; again: string[]; capped: boolean }> {
  const claimed: string[] = [];
  const again: string[] = [];
  const skip: string[] = [];
  let served: string[] = [];
  let started = 0;
  while (started < allowance && claimed.length < MAX_CLAIMS_PER_TICK) {
    if (remainingMs && remainingMs() < DISPATCH_TIME_MARGIN_MS) {
      logger.warn('[Loops] Stopping dispatch: too little Lambda time left to record another run');
      break;
    }
    const loop = await loopRepository.claimDue(now, LOOP_LEASE_MS, skip, served);
    if (!loop) {
      if (served.length === 0) break;
      served = [];
      continue;
    }
    claimed.push(loop.id);
    served.push(loop.userId);
    let opened: LaneOpened = false;
    try {
      opened = await dispatchLoop(loop, now, logger, { lanesPerUser, allowanceLeft: room - started });
    } catch (error) {
      logger.error(`[Loops] Failed to dispatch loop ${loop.id}`, error as Error);
    }
    if (opened) started++;
    if (opened === 'again') again.push(loop.id);
    else skip.push(loop.id);
    // Started, paused or deferred: each shows on the loop page.
    await pushLoopChanged(loop.userId, loop.id, logger);
  }
  // Stopping at MAX_CLAIMS_PER_TICK is not the run cap, so it does not count as capped.
  return { claimed, skipped: skip, again, capped: started >= allowance };
}

/**
 * Reopens loop tickets left `in_progress` with no run working them: (a) claimed but never linked to a run
 * (a crash between claim and `setExecution`), once the claim is older than a lease and the loop has no run
 * in flight that could still link it; (b) linked to a cloud run that is gone or finished and is not the
 * loop's active run, with no resumed event waiting to fold it. Desktop runs belong to the runner lease sweep.
 */
async function recoverStrandedTickets(now: Date, logger: Logger): Promise<void> {
  const loops = new Map<string, ILoop | null>();
  for (const ticket of await workItemRepository.listInProgressForLoops(MAX_LIVENESS_SWEEP)) {
    try {
      const loopId = ticket.loopId!;
      if (!loops.has(loopId)) loops.set(loopId, await loopRepository.findById(loopId));
      const loop = loops.get(loopId);
      if (!loop || !(await isStranded(ticket, loop, now))) continue;
      if (!(await workItemRepository.releaseStranded(ticket.id, ticket.executionId))) continue;
      await makeDueIfReady(loop, now);
      logger.warn(`[Loops] Reopened stranded ticket ${ticket.id} of loop ${loop.id}`, {
        executionId: ticket.executionId,
      });
    } catch (error) {
      logger.error(`[Loops] Failed to check ticket ${ticket.id} for a stranded claim`, error as Error);
    }
  }
}

async function isStranded(ticket: IWorkItem, loop: ILoop, now: Date): Promise<boolean> {
  const claimExpired = new Date(ticket.updatedAt).getTime() < now.getTime() - LOOP_LEASE_MS;
  // Unlinked: a lane opening may have crashed before linking it while its run works the ticket, so wait for no lane.
  if (!ticket.executionId) return activeLaneCount(loop) === 0 && claimExpired;
  if (loop.activeExecutionIds?.includes(ticket.executionId)) return false;
  const execution = await agentExecutionRepository.findById(ticket.executionId);
  // A desktop claim links its ticket before the run doc exists, so a missing run only counts once the claim is old.
  if (!execution && !claimExpired) return false;
  if (execution && (execution.runner === 'desktop' || ACTIVE_AGENT_EXECUTION_STATUSES.includes(execution.status))) {
    return false;
  }
  return !(await loopEventRepository.hasUnfolded(ticket.executionId));
}

/**
 * Flags live loops that should be running ready tickets but are not (`idleAlarmCandidate` plus a ready
 * ticket), and clears the flag once that stops holding. No self-heal: such a loop is already due, so
 * something outside the scheduler's holds keeps it from running and its owner should look.
 */
async function raiseIdleAlarms(now: Date, logger: Logger, remainingMs?: RemainingTime): Promise<void> {
  const [pastDue, alarmed] = await Promise.all([
    loopRepository.listPastDueLive(new Date(now.getTime() - LOOP_IDLE_ALARM_FLOOR_MIN * MINUTE_MS), MAX_LIVENESS_SWEEP),
    loopRepository.listAlarmed(MAX_LIVENESS_SWEEP, ['idle_with_work']),
  ]);
  const candidates = new Map([...alarmed, ...pastDue].map(loop => [loop.id, loop]));
  for (const loop of candidates.values()) {
    if (remainingMs && remainingMs() < SWEEP_TIME_MARGIN_MS) {
      logger.warn('[Loops] Little Lambda time left; the rest of the idle alarm sweep waits for the next tick');
      return;
    }
    try {
      // An untriaged ticket is work too: the loop's next run triages it.
      const ready =
        idleAlarmCandidate(loop, now) &&
        ((await workItemRepository.findNextReadyForLoop(loop.userId, loop.id, loop.stages, desktopStagesOf(loop))) ??
          (await workItemRepository.listUntriagedForLoop(loop.userId, loop.id, 1))[0]);
      if (ready) {
        const minutes = Math.round((now.getTime() - new Date(loop.nextRunAt!).getTime()) / MINUTE_MS);
        await loopRepository.setAlarm(loop.id, {
          kind: 'idle_with_work',
          reason:
            loop.wakeMode === 'tickets'
              ? `Ready tickets waiting, but no run for ${minutes} min since the first one arrived`
              : `Ready tickets waiting, but no run for ${minutes} min past its schedule`,
          since: now,
        });
      } else if (loop.alarm?.kind === 'idle_with_work') {
        await loopRepository.clearAlarm(loop.id, 'idle_with_work');
      }
    } catch (error) {
      logger.error(`[Loops] Failed to check loop ${loop.id} for idling`, error as Error);
    }
  }
}

/**
 * Flags one of the loop's active cloud runs once it has gone far longer than its usual runs. Raised, never aborted:
 * the heartbeat rule already folds a dead run and the credit cap bounds spend, so a long live run is the
 * owner's call. The fold clears the alarm (`foldRun`).
 */
async function raiseLongRun(loop: ILoop, execution: IAgentExecution, executionId: string, now: Date): Promise<void> {
  if (execution.status === 'paused' || execution.runner === 'desktop') return;
  const ageMs = now.getTime() - new Date(execution.createdAt).getTime();
  if (ageMs <= LOOP_LONG_RUN_FLOOR_MS) return;
  const durations = (
    await agentExecutionRepository.listRecentForLoop(loop.id, loop.sessionId, LOOP_LONG_RUN_SAMPLE + 1)
  )
    .filter(run => run.id !== executionId && run.status === 'completed' && run.completedAt && run.createdAt)
    .slice(0, LOOP_LONG_RUN_SAMPLE)
    .map(run => new Date(run.completedAt!).getTime() - new Date(run.createdAt).getTime());
  if (ageMs <= longRunThresholdMs(durations)) return;
  const usual = durations.length >= LOOP_LONG_RUN_MIN_SAMPLES ? median(durations) : 0;
  const minutes = Math.round(ageMs / MINUTE_MS);
  await loopRepository.setAlarm(loop.id, {
    kind: 'long_run',
    reason:
      usual > 0
        ? `Run going for ${minutes} min, about ${Math.round(ageMs / usual)}x longer than usual`
        : `Run going for ${minutes} min`,
    since: now,
    executionId,
  });
}

/** Parents waiting on children legitimately idle for hours; the executor's own stale sweep skips them too. */
const WAITING_ON_CHILDREN = ['awaiting_subagent', 'awaiting_dag_children'];

/** How long (ms) a live executor gets to end a stopped run itself, past a tool call in flight (web_fetch: ~2 min). */
export const ABORT_GRACE_MS = 3 * 60_000;

/**
 * Stop only sets `abortedAt` on a running run (`handleAbort`); its executor ends it at the next iteration. One
 * still active past ABORT_GRACE_MS lost its executor mid-tool, so it is aborted here and folds as aborted at once,
 * not as stalled once `updatedAt` (which the Stop write itself bumps) goes stale. 'raced' when it ended meanwhile:
 * the next reconcile reads where it ended.
 */
async function endUnansweredStop(
  execution: IAgentExecution,
  executionId: string,
  now: Date
): Promise<'aborted' | 'raced' | undefined> {
  if (!execution.abortedAt || now.getTime() - new Date(execution.abortedAt).getTime() < ABORT_GRACE_MS) return;
  return (await agentExecutionRepository.claimExecution(executionId, [execution.status], 'aborted'))
    ? 'aborted'
    : 'raced';
}

/**
 * Folds a run's outcome into its ticket and, when that moved the ticket to another stage, fires the stage
 * triggers listening there. False when the ticket was no longer in progress under the run (it set its own status,
 * or handed it off).
 */
async function foldTicket(
  loop: ILoop,
  ticket: IWorkItem,
  executionId: string,
  patch: WorkItemPatch,
  uncount?: boolean
): Promise<boolean> {
  const folded = await workItemRepository.foldTicketRun(ticket.id, executionId, patch, uncount);
  if (folded && patch.stage && patch.stage !== ticket.stage) {
    await fireStageTriggers({ userId: loop.userId, ticket: { ...ticket, ...(patch as Partial<IWorkItem>) }, loop });
  }
  return folded;
}

/**
 * After a fold: make the loop due if it has ready work. A `tickets` wake-mode loop checks even when the run
 * worked no ticket, since nothing else will schedule its next run.
 */
async function makeDueAfterFold(loop: ILoop, ticket: IWorkItem | null, now: Date): Promise<void> {
  if (ticket || loop.wakeMode === 'tickets') await makeDueIfReady(loop, now);
}

/** Folds each of the loop's finished lanes, re-reading the loop between them so each fold sees the last. */
async function reconcileLoop(loop: ILoop, now: Date): Promise<void> {
  let current: ILoop | null = loop;
  for (const [i, executionId] of (loop.activeExecutionIds ?? []).entries()) {
    if (i > 0) current = await loopRepository.findById(loop.id);
    if (!current) return;
    if (current.activeExecutionIds?.includes(executionId)) await reconcileRun(current, executionId, now);
  }
}

async function reconcileRun(loop: ILoop, executionId: string, now: Date): Promise<void> {
  const execution = await agentExecutionRepository.findById(executionId);

  // A run paused at the confidence gate waits on its owner, possibly for days: park its ticket as unsure
  // and free the loop for its other tickets. Checked before the stale rule so it is never folded as stalled.
  if (execution?.status === 'paused' && execution.pendingGate) {
    const ticket = await workItemRepository.findByExecutionId(executionId);
    await parkUnsure(loop.id, execution, executionId, execution.pendingGate, ticket);
    await stampOutcome(executionId, 'unsure');
    await loopRepository.foldRun(loop.id, executionId, { $set: { lastRunAt: now } });
    await makeDueAfterFold(loop, ticket, now);
    return;
  }

  if (execution && ACTIVE_AGENT_EXECUTION_STATUSES.includes(execution.status)) {
    if (WAITING_ON_CHILDREN.includes(execution.status)) return;
    const stopped = await endUnansweredStop(execution, executionId, now);
    if (stopped === 'raced') return;
    if (stopped === 'aborted') execution.status = 'aborted';
    // An updatedAt heuristic, same threshold and statuses as the start-time stale sweep, which
    // aborts the doc on the owner's next start. A legitimately long-quiet run is folded as failed here.
    else if (now.getTime() - new Date(execution.updatedAt).getTime() < STALE_ACTIVE_MS) {
      return raiseLongRun(loop, execution, executionId, now);
    } else {
      // Folded as stalled below; aborted first so an executor still alive stops instead of running untracked.
      // Best effort: a failed abort must not hold the fold back.
      await agentExecutionRepository
        .setAbortFlag(executionId)
        .then(() => agentExecutionRepository.claimExecution(executionId, [execution.status], 'aborted'))
        .catch(error => new Logger().warn('[Loops] Could not abort a stalled run', { executionId, error }));
    }
  }

  // The ticket this run worked, if any. Its fold is conditional on it still being in_progress under this
  // run, so a run that blocked or closed its own ticket through loop_ticket_update is not overwritten.
  const ticket = await workItemRepository.findByExecutionId(executionId);

  if (execution?.status === 'completed' && stoppedByGate(execution)) {
    // The owner stopped it at the gate before a tick detached it: a rejected unsure, not a success.
    const gate = execution.gateHistory?.at(-1);
    // Resolved from gateHistory too, in case gate_response's best-effort log write failed.
    if (gate)
      await loopEventRepository.resolveUnsure(unsureEventFields(runOf(loop.id, execution, executionId), gate, ticket), {
        outcome: gate.resolution,
        by: gate.resolvedBy,
        at: gate.resolvedAt,
      });
    if (ticket) await workItemRepository.foldTicketRun(ticket.id, executionId, gateStopPatch(execution));
    await stampOutcome(executionId, 'unsure');
    await loopRepository.foldRun(loop.id, executionId, { $set: { lastRunAt: execution.completedAt ?? now } });
    await makeDueAfterFold(loop, ticket, now);
    return;
  }

  if (execution?.status === 'completed') {
    const ticketFolded = ticket
      ? await foldTicket(loop, ticket, executionId, advancePatch(loop, ticket, execution.createdAt))
      : false;
    const answer = (execution.result as { answer?: unknown } | undefined)?.answer;
    // A triage run's answer is a summary of priorities set, not the loop's memory.
    const triage = execution.loopRunKind === 'triage';
    const memory = triage
      ? { notes: loop.memory?.notes ?? '', nextAction: loop.memory?.nextAction ?? '' }
      : parseLoopMemory(typeof answer === 'string' ? answer : '', loop.memory);
    const lastRunAt = execution.completedAt ?? now;
    // Idle: no ticket, memory unchanged, and no ticket of the loop touched from the run's start to this
    // fold (to now, not completedAt, so a ticket change since the run ended is not overwritten below).
    const idle =
      !ticket &&
      !(loop.idleResetAt && new Date(loop.idleResetAt) > new Date(execution.createdAt)) &&
      memory.notes === (loop.memory?.notes ?? '') &&
      memory.nextAction === (loop.memory?.nextAction ?? '') &&
      (await workItemRepository.countTouchedForLoop(loop.userId, loop.id, new Date(execution.createdAt), now)) === 0;
    // A tickets-mode loop never backs off: with nextRunAt unset it costs nothing until a ticket makes it due.
    const ticketsOnly = loop.wakeMode === 'tickets';
    const backsOff = idle && !ticketsOnly;
    const runMemory = {
      ...memory,
      startedAt: new Date(execution.createdAt),
      updatedAt: now,
      ...(ticket && { ticketTitle: ticket.title }),
    };
    const foldUpdate = (idleRun: boolean, schedule: boolean) => {
      const idleStreak = idleRun && !ticketsOnly ? (loop.idleStreak ?? 0) + 1 : 0;
      return {
        $set: {
          lastRunAt,
          consecutiveFailures: 0,
          idleStreak,
          ...(schedule &&
            idleRun &&
            !ticketsOnly && {
              nextRunAt: new Date(
                new Date(lastRunAt).getTime() + backoffMinutes(loop.intervalMinutes, idleStreak) * MINUTE_MS
              ),
            }),
        },
        $inc: { runCount: 1 },
        // A ticket arriving mid-run made it due; makeDueAfterFold sets that again if the ticket is still ready.
        $unset: { statusReason: '' as const, ...(schedule && ticketsOnly && { nextRunAt: '' as const }) },
      };
    };
    // `loop` was read at tick start: a Run now or owner edit landing since then (idleResetAt) must keep its
    // nextRunAt and end the idle streak, so the scheduling fold is conditional and falls back to one without it.
    const guarded = backsOff || ticketsOnly;
    // Stamped before the fold, as reconcile never revisits a folded run; restamped if the fold turns out not idle.
    await stampOutcome(executionId, ticket ? completedOutcome(ticket, ticketFolded) : idle ? 'idle' : 'done');
    const folded = await loopRepository.foldRun(
      loop.id,
      executionId,
      foldUpdate(idle, true),
      triage ? undefined : runMemory,
      guarded ? new Date(execution.createdAt) : undefined
    );
    if (!folded && guarded) {
      const refolded = await loopRepository.foldRun(
        loop.id,
        executionId,
        foldUpdate(false, false),
        triage ? undefined : runMemory
      );
      // Not when another tick already folded the run: its outcome stands.
      if (refolded && !ticket && idle) await stampOutcome(executionId, 'done');
    }
    // After the idle check, so a triage run that set nothing still backs off.
    if (triage) await workItemRepository.defaultUntriaged(execution.triageWorkItemIds ?? [], now);
    await makeDueAfterFold(loop, ticket, now);
    return;
  }

  // Older runs stored the member cap as insufficient_credits; both pause the loop.
  const memberCap = execution?.error?.message === creditService.MEMBER_CREDIT_CAP_MESSAGE;
  if (execution?.failureReason === 'credit_cap' || (execution?.failureReason === 'spend_cap' && !memberCap)) {
    // Not the ticket's fault either, and not a failure. Not made due now: the interval and the pacing defer
    // decide the next run, or a paced cap would turn into a one-iteration run every tick. A new account's
    // spend cap is a rolling window, so the next run past it simply goes ahead.
    if (ticket) await workItemRepository.foldTicketRun(ticket.id, executionId, { status: 'open' }, true);
    await stampOutcome(executionId, 'budget_stopped');
    const cap = Math.round((execution.creditCap ?? 0) * 100) / 100;
    const lastRunAt = execution.completedAt ?? now;
    await loopRepository.foldRun(loop.id, executionId, {
      $set: {
        lastRunAt,
        // In tickets mode the interval is the retry delay: the reopened ticket would otherwise wait for a new one.
        ...(loop.wakeMode === 'tickets' && {
          nextRunAt: new Date(new Date(lastRunAt).getTime() + loop.intervalMinutes * MINUTE_MS),
        }),
        statusReason:
          execution.failureReason === 'credit_cap'
            ? `Last run stopped at its credit cap (${cap} credits)`
            : "Last run stopped at the new account's spend cap",
      },
    });
    return;
  }

  if (execution?.failureReason === 'insufficient_credits' || execution?.failureReason === 'spend_cap') {
    // Not the ticket's fault: it goes back to open (uncounted), and the loop pauses.
    if (ticket) await workItemRepository.foldTicketRun(ticket.id, executionId, { status: 'open' }, true);
    await stampOutcome(executionId, 'budget_stopped');
    const folded = await loopRepository.foldRun(loop.id, executionId, {
      $set: { lastRunAt: execution.completedAt ?? now },
    });
    // Conditional on 'live' so an owner's pause during the run stays an owner pause (no autoResume).
    // The credit auto-resume also waits for an org member's cap to clear, so only the label differs.
    const statusReason = memberCap ? MEMBER_CAP_PAUSE_REASON : 'Out of credits';
    if (folded) {
      await loopRepository.updateForUser(
        loop.id,
        loop.userId,
        { status: 'paused', statusReason, autoResume: 'credits' },
        'live'
      );
    }
    return;
  }

  const reason = failureReason(execution);
  if (ticket) {
    await workItemRepository.foldTicketRun(ticket.id, executionId, { status: 'blocked', statusReason: reason });
  }
  if (execution) await stampOutcome(executionId, 'failed');
  const folded = await loopRepository.foldRun(loop.id, executionId, {
    $set: { statusReason: reason, lastRunAt: execution?.completedAt ?? now },
    $inc: { consecutiveFailures: 1 },
  });
  // A separate conditional write, so an owner's pause landing mid-tick is never overwritten.
  if (folded) await loopRepository.markErroredIfFailing(loop.id, MAX_CONSECUTIVE_FAILURES);
  if (ticket) await makeDueIfReady(loop, now);
}

export const MEMBER_CAP_PAUSE_REASON = 'Reached your organization credit limit';

function failureReason(execution: IAgentExecution | null): string {
  return !execution
    ? 'Run not found'
    : execution.status === 'aborted'
      ? 'Run aborted'
      : execution.status === 'failed'
        ? (toCallerSafeError(execution.error) ?? 'Run failed')
        : 'Run stalled';
}

/** Stats side data only: a failed write must not abort the fold around it. */
async function stampOutcome(executionId: string, outcome: LoopRunOutcome): Promise<void> {
  await agentExecutionRepository
    .setLoopOutcome(executionId, outcome)
    .catch(error => new Logger().warn('[Loops] Could not record the run outcome', { executionId, error }));
}

/**
 * A completed ticket run's outcome: `done` when its fold advanced the ticket. When the fold found the ticket no
 * longer in progress, the run set it itself: parked on a question (`unsure`), blocked, or moved on (`done`).
 */
function completedOutcome(ticket: IWorkItem, folded: boolean): LoopRunOutcome {
  if (folded || ticket.status !== 'blocked') return 'done';
  return ticket.statusReason?.startsWith(UNSURE_PREFIX) ? 'unsure' : 'blocked';
}

const stoppedByGate = (execution: IAgentExecution): boolean =>
  (execution.result as { stoppedByGate?: unknown } | undefined)?.stoppedByGate === true;

const gateStopPatch = (execution: IAgentExecution): WorkItemPatch => ({
  status: 'blocked',
  statusReason: unsureReason(execution.gateHistory?.at(-1)?.reason),
});

const runOf = (loopId: string, execution: IAgentExecution, executionId: string) => ({
  loopId,
  userId: execution.userId,
  executionId,
});

/** Logs the gate as an `unsure` loop event and blocks the run's ticket, if it is still in_progress under it. */
async function parkUnsure(
  loopId: string,
  execution: IAgentExecution,
  executionId: string,
  gate: IPendingGate,
  ticket: IWorkItem | null
): Promise<void> {
  await loopEventRepository.recordUnsure(unsureEventFields(runOf(loopId, execution, executionId), gate, ticket));
  if (ticket) {
    await workItemRepository.foldTicketRun(ticket.id, executionId, {
      status: 'blocked',
      statusReason: unsureReason(gate.reason),
    });
  }
}

/**
 * Folds a run its owner resumed from the gate back into its ticket once the run ends, as `reconcileLoop`
 * does for a loop's active run, but without touching the loop's memory, run count or failure count:
 * only the active run feeds those. A resumed run that pauses again is parked under a new event.
 * Returns whether its ticket changed.
 */
async function foldResumedRun(event: ILoopEvent, now: Date): Promise<boolean> {
  const executionId = event.executionId;
  const loop = await loopRepository.findById(event.loopId);
  // Resumed before any tick detached it, the run is still one of the loop's lanes and reconcileLoop folds it.
  if (!loop || loop.activeExecutionIds?.includes(executionId)) {
    await loopEventRepository.markFolded(event.id, now);
    return false;
  }

  const execution = await agentExecutionRepository.findById(executionId);
  const ticket = await workItemRepository.findByExecutionId(executionId);

  if (execution && ACTIVE_AGENT_EXECUTION_STATUSES.includes(execution.status)) {
    const gate = execution.pendingGate;
    if (execution.status === 'paused' && gate) {
      if (new Date(gate.requestedAt).getTime() === new Date(event.requestedAt).getTime()) return false;
      await parkUnsure(loop.id, execution, executionId, gate, ticket);
      await stampOutcome(executionId, 'unsure');
      await loopEventRepository.markFolded(event.id, now);
      return true;
    }
    // Same stale rule as reconcileLoop, so a resumed run whose executor died does not hold its ticket forever.
    if (WAITING_ON_CHILDREN.includes(execution.status)) return false;
    const stopped = await endUnansweredStop(execution, executionId, now);
    if (stopped === 'raced') return false;
    if (stopped === 'aborted') execution.status = 'aborted';
    else if (now.getTime() - new Date(execution.updatedAt).getTime() < STALE_ACTIVE_MS) return false;
  }

  const completed = execution?.status === 'completed';
  const gateStopped = completed && stoppedByGate(execution);
  let folded = false;
  if (ticket) {
    // The owner resumed while a tick was parking the run, so the park blocked the ticket after
    // handleGateResponse tried to move it back: undo that before folding.
    const resumed =
      ticket.status === 'blocked' &&
      !!ticket.statusReason?.startsWith(UNSURE_PREFIX) &&
      (await workItemRepository.resumeBlockedRun(ticket.id, executionId));
    const patch = completed
      ? gateStopped
        ? gateStopPatch(execution)
        : advancePatch(loop, ticket, execution.createdAt)
      : { status: 'blocked' as const, statusReason: failureReason(execution) };
    folded = await foldTicket(loop, ticket, executionId, patch);
    if (resumed) ticket.status = 'in_progress';
  }
  if (execution) {
    await stampOutcome(
      executionId,
      !completed ? 'failed' : gateStopped ? 'unsure' : ticket ? completedOutcome(ticket, folded) : 'done'
    );
  }
  await loopEventRepository.markFolded(event.id, now);
  if (ticket) await makeDueIfReady(loop, now);
  return true;
}

/**
 * Lifts a pause the scheduler set itself: a budget pause once its `nextRunAt` (the next UTC midnight) has
 * passed, a credit pause once the account the executor bills can pay again. Logs each resume; the notice
 * sweep resolves the pause notice at the end of the tick.
 */
async function resumeIfDue(loop: ILoop, now: Date): Promise<boolean> {
  const kind = loop.autoResume!;
  // Priced like admit, on the model the next run will use, so a stage-model loop does not resume only to re-pause.
  const canPay = () => canPayAgain(loop, async () => iterationPrice(loop, await nextRunModel(loop)));
  if (kind === 'budget' && (!loop.nextRunAt || new Date(loop.nextRunAt) > now)) return false;
  if (kind === 'credits' && !(await canPay())) {
    await loopRepository.deferCreditsResumeCheck(loop.id, now);
    return false;
  }
  // A `tickets` wake-mode loop runs only for a ticket, so it is due again only if one is ready.
  const tickets = loop.wakeMode === 'tickets';
  if (!(await loopRepository.resumeAutoPaused(loop.id, kind, tickets ? null : now))) return false;
  if (tickets) await makeDueIfReady({ ...loop, status: 'live' }, now);
  if (!loop.lastExecutionId) return true;
  await loopEventRepository.recordAutoResumed({
    loopId: loop.id,
    userId: loop.userId,
    executionId: loop.lastExecutionId,
    reason: kind === 'budget' ? 'Daily budget reset' : 'Credits available again',
    requestedAt: now,
  });
  return true;
}

/** Pauses a claimed loop until its owner (or the scheduler, by `autoResume`) sets it live again. */
async function pauseClaimed(loop: ILoop, patch: Record<string, unknown>): Promise<boolean> {
  // Conditional on 'live' so an owner's pause landing mid-dispatch is not overwritten.
  const paused = await loopRepository.updateForUser(
    loop.id,
    loop.userId,
    { status: 'paused', ...patch, leaseUntil: null },
    'live'
  );
  if (!paused) await loopRepository.releaseLease(loop.id);
  return !!paused;
}

/**
 * Admission before a run (`loopAdmission`), acting on a refusal: an out-of-credits payer pauses the loop
 * for credits (no execution created), a spent loop budget or all-loops budget pauses until 00:00 UTC, and
 * a short paced allowance defers the loop, staying live, to when it covers one iteration. Returns the
 * run's credit cap (undefined: none), or null when it did not admit.
 */
async function admit(
  loop: ILoop,
  model: string,
  now: Date,
  logger: Logger
): Promise<{ creditCap?: number; iterationCredits: number } | null> {
  const admission = await loopAdmission(loop, model, now);
  if (admission.ok) return { creditCap: admission.creditCap, iterationCredits: admission.iterationCredits };
  const tomorrow = nextUtcMidnight(now);
  switch (admission.kind) {
    case 'credits':
      await pauseClaimed(loop, { statusReason: 'Out of credits', autoResume: 'credits' });
      logger.info(`[Loops] Loop ${loop.id} not started: its payer is out of credits`);
      break;
    case 'loop_budget':
      // A budget under one run would only pause again at midnight, so the owner resumes it after raising it.
      if (admission.belowOneRun !== undefined) {
        if (await pauseClaimed(loop, { statusReason: budgetBelowRunReason(admission.belowOneRun) })) {
          logger.info(`[Loops] Loop ${loop.id} has a daily budget below one run`);
        }
      } else if (
        await pauseClaimed(loop, { autoResume: 'budget', statusReason: BUDGET_PAUSE_REASON, nextRunAt: tomorrow })
      ) {
        logger.info(`[Loops] Loop ${loop.id} reached its daily budget`);
      }
      break;
    case 'user_budget': {
      const paused = await loopRepository.pauseAllLiveForUser(loop.userId, {
        statusReason: USER_BUDGET_PAUSE_REASON,
        autoResume: 'budget',
        nextRunAt: tomorrow,
      });
      // The pause above leaves a loop with a lane running live; it shows the budget hold instead.
      await loopRepository.holdForCapacity(loop.id, 'budget', now);
      logger.info(`[Loops] User ${loop.userId} reached the all-loops daily budget; paused ${paused} loops`);
      break;
    }
    case 'paced':
      await loopRepository.deferUntil(loop.id, admission.readyAt, now);
      logger.info(`[Loops] Loop ${loop.id} deferred by pacing until ${admission.readyAt.toISOString()}`);
      break;
  }
  return null;
}

const listReady = (loop: ILoop) =>
  workItemRepository.listReadyForLoop(loop.userId, loop.id, loop.stages, desktopStagesOf(loop));

const claimable = (loop: ILoop, tickets: IWorkItem[], onlyPriorities?: WorkItemPriority[]) => {
  const limit = ticketRunLimit(loop.stages);
  return tickets.filter(
    ticket => (ticket.runCount ?? 0) < limit && (!onlyPriorities || onlyPriorities.includes(ticket.priority!))
  );
};

/** Whether one of the loop's lanes is a triage run, so a second one does not triage the same tickets. */
const triageInFlight = async (loop: ILoop): Promise<boolean> =>
  activeLaneCount(loop) > 0 &&
  (await agentExecutionRepository.find({ _id: { $in: loop.activeExecutionIds }, loopRunKind: 'triage' })).length > 0;

/** Only p2/p3 tickets are ready and today's p2 runs are used up: wait for 00:00 UTC rather than run the goal. */
async function holdForP2(loop: ILoop, now: Date, logger: Logger): Promise<void> {
  // A new p0/p1 ticket makes the loop due early (makeDueIfReady), and the next dispatch clears the hold.
  await loopRepository.deferUntil(loop.id, nextUtcMidnight(now), now, 'priority_budget');
  logger.info(`[Loops] Loop ${loop.id} held: its p2 runs for today are used up`);
}

/**
 * The model the loop's next ticket run will use (`loopRunModel` on the ticket `claimNextTicket` would claim), else
 * the loop's. Read-only, so pricing a run that does not start writes nothing.
 */
async function nextRunModel(loop: ILoop, ready?: IWorkItem[], onlyPriorities?: WorkItemPriority[]): Promise<string> {
  if (!loop.escalationModel && !loop.stageConfig?.some(entry => entry.model || entry.escalationModel)) {
    return loop.model;
  }
  const next = claimable(loop, ready ?? (await listReady(loop)), onlyPriorities)[0];
  return next
    ? loopRunModel(loop, stageConfigOf(loop, next.stage), (next.runCount ?? 0) + 1, ticketRunLimit(loop.stages)).model
    : loop.model;
}

/**
 * The loop's p2 daily cap (`p2RunsPerDay`), applied before a claim: the ready p2s beyond today's remaining p2 runs
 * are demoted to p3, newest first and never an owner-set one, and once none remain the pick is limited to p0/p1.
 * `cloudReady` says whether a p2/p3 ticket the limit now holds back was ready for a cloud run. Read per lane, so
 * lanes opened in one tick see each other's runs.
 */
async function applyP2Cap(
  loop: ILoop,
  now: Date
): Promise<{ onlyPriorities?: WorkItemPriority[]; cloudReady: boolean }> {
  if (loop.p2RunsPerDay === undefined) return { cloudReady: false };
  const left = await p2RunsLeft(loop, now);
  // Desktop stages included: a desktop p2 run uses the same daily runs.
  const ready = await workItemRepository.listReadyForLoop(loop.userId, loop.id, loop.stages);
  const overflow = ready
    .filter(ticket => ticket.priority === 'p2')
    .slice(left)
    .filter(ticket => ticket.prioritySetBy !== 'owner')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, MAX_DEMOTES_PER_LOOP_TICK);
  for (const ticket of overflow) await workItemRepository.demoteIfAgentSet(ticket.id, now);
  if (left > 0) return { cloudReady: false };
  const desktopStages = desktopStagesOf(loop);
  const limit = ticketRunLimit(loop.stages);
  return {
    onlyPriorities: PRIORITIES_OVER_P2_CAP,
    // A ticket out of runs is not held back: claimNextTicket blocks it for its owner this tick.
    cloudReady: ready.some(
      ticket =>
        !PRIORITIES_OVER_P2_CAP.includes(ticket.priority!) &&
        !desktopStages.includes(ticket.stage ?? '') &&
        (ticket.runCount ?? 0) < limit
    ),
  };
}

/**
 * Claims the first ticket of `ready` (the loop's ready tickets, never in a desktop stage) this run can take, of
 * `onlyPriorities` when given, with its index; a null ticket means a plain goal run. A ticket that has used up its
 * runs (`ticketRunLimit`) is blocked for its owner instead, whatever its priority, and the next one is tried.
 */
async function claimNextTicket(
  loop: ILoop,
  ready: IWorkItem[],
  onlyPriorities?: WorkItemPriority[]
): Promise<{ ticket: IWorkItem | null; index: number }> {
  const limit = ticketRunLimit(loop.stages);
  for (const [index, next] of ready.entries()) {
    const runs = next.runCount ?? 0;
    if (runs >= limit) {
      await workItemRepository.updateForUser(
        next.id,
        loop.userId,
        { status: 'blocked', statusReason: `Ran ${runs} times without finishing` },
        'open'
      );
      continue;
    }
    if (onlyPriorities && !onlyPriorities.includes(next.priority!)) continue;
    const claimed = await workItemRepository.claimForRun(next.id, loop.id);
    if (claimed) return { ticket: claimed, index };
  }
  return { ticket: null, index: -1 };
}

/** Best effort: a failed release must not hide the dispatch error or skip the lease release. */
async function releaseTicket(ticket: IWorkItem, logger: Logger): Promise<void> {
  await workItemRepository
    .releaseClaim(ticket.id)
    .catch(error => logger.warn(`[Loops] Could not release ticket ${ticket.id}`, { error }));
}

/** Whether a lane opened; `again` when the loop stays due with a free lane and another ready ticket. */
type LaneOpened = boolean | 'again';

/**
 * Pushes a loop with a lane running (or a desktop-only loop) but nothing to claim to its next interval
 * (a `tickets` wake-mode loop: no next run); a ticket change makes it due again.
 */
async function parkLaneless(loop: ILoop, now: Date): Promise<void> {
  const parked = await loopRepository.updateForUser(
    loop.id,
    loop.userId,
    { nextRunAt: nextIntervalRunAt(loop, now), leaseUntil: null },
    'live'
  );
  if (!parked) await loopRepository.releaseLease(loop.id);
}

/**
 * Opens one lane on a claimed loop: admits it, splits the admitted credit cap across the lanes the loop can still
 * open, claims its next ready ticket and starts the run. A second lane only ever works a ticket, never a goal run.
 * Kept to one lane per call so an event-driven dispatch can reuse it as is.
 */
async function dispatchLoop(
  loop: ILoop,
  now: Date,
  logger: Logger,
  lanes: { lanesPerUser: number; allowanceLeft: number }
): Promise<LaneOpened> {
  const activeLanes = activeLaneCount(loop);
  let ticket: IWorkItem | null = null;
  let index = -1;
  let ready: IWorkItem[] = [];
  let onlyPriorities: WorkItemPriority[] | undefined;
  let result: Awaited<ReturnType<typeof startAgentExecution>>;
  let creditCap: number | undefined;
  const race = { lost: false };
  try {
    const userLanes = await loopRepository.countLanesForUser(loop.userId);
    if (userLanes >= lanes.lanesPerUser) {
      await loopRepository.holdForCapacity(loop.id, 'user', now);
      logger.info(`[Loops] Loop ${loop.id} not started: its owner has ${userLanes} cloud loop runs in flight`);
      return false;
    }
    // Untriaged tickets come first: a triage run sets their priorities and works no ticket. It takes a lane, and
    // one is enough: while it runs, the other lanes work only tickets that have a priority.
    const untriaged = await workItemRepository.listUntriagedForLoop(loop.userId, loop.id, LOOP_TRIAGE_BATCH);
    if (untriaged.length > 0 && !(await triageInFlight(loop))) {
      // Free lanes beside the triage stay due for the tickets that already have a priority.
      const more =
        claimable(
          loop,
          (await listReady(loop)).filter(ticket => ticket.priority)
        ).length > 0;
      return await dispatchTriage(loop, untriaged, now, logger, more);
    }
    const p2 = await applyP2Cap(loop, now);
    onlyPriorities = p2.onlyPriorities;
    ready = (await listReady(loop)).filter(ticket => untriaged.length === 0 || ticket.priority);
    const ticketsLeft = claimable(loop, ready, onlyPriorities).length;
    // A desktop-only loop has no cloud work: a goal run would only spend the budget its desktop claims need.
    if (ticketsLeft === 0 && (activeLanes > 0 || isDesktopOnlyLoop(loop))) {
      if (p2.cloudReady) await holdForP2(loop, now, logger);
      else await parkLaneless(loop, now);
      return false;
    }
    // Priced on the ticket nextRunModel peeks at; an owner edit landing between the peek and the
    // claim can start a run on a differently priced model. Claim first and release on refusal if that bites.
    const admission = await admit(loop, await nextRunModel(loop, ready, onlyPriorities), now, logger);
    if (!admission) return false;
    const lanesLeft = Math.min(
      loopMaxConcurrent(loop) - activeLanes,
      lanes.lanesPerUser - userLanes,
      lanes.allowanceLeft,
      ticketsLeft
    );
    const cap = laneCreditCap(admission.creditCap, lanesLeft, admission.iterationCredits);
    if (cap === 'too_small') {
      await loopRepository.holdForCapacity(loop.id, 'budget', now);
      logger.info(`[Loops] Loop ${loop.id} not started: a lane's share of the budget is under one iteration`);
      return false;
    }
    creditCap = cap;
    ({ ticket, index } = await claimNextTicket(loop, ready, onlyPriorities));
    if (!ticket && p2.cloudReady) {
      await holdForP2(loop, now, logger);
      return false;
    }
    if (!ticket && activeLanes > 0) {
      await parkLaneless(loop, now);
      return false;
    }
    // The stage's settings apply only to a run working a ticket in it; a plain goal run uses the loop's.
    const stage = ticket ? stageConfigOf(loop, ticket.stage) : {};
    const { model, escalated } = ticket
      ? loopRunModel(loop, stage, ticket.runCount ?? 0, ticketRunLimit(loop.stages))
      : { model: loop.model, escalated: false };
    const [directives, overseen, handoffTargets, answered, skills, reflections] = await Promise.all([
      loopDirectiveRepository.listOpenForLoop(loop.userId, loop.id, LOOP_PROMPT_DIRECTIVES),
      Promise.all((loop.oversees ?? []).map(id => loopRepository.findByIdAndUserId(id, loop.userId))),
      Promise.all((loop.handoffTargets ?? []).map(id => loopRepository.findByIdAndUserId(id, loop.userId))),
      ticket ? loopEventRepository.listAnsweredForTicket(loop.userId, ticket.id, LOOP_PROMPT_ANSWERS) : [],
      renderLoopStageSkills(loop.userId, stage.skills, logger),
      agentExecutionRepository.listLoopReflections(
        loop.id,
        loop.sessionId,
        ticket?.id ?? null,
        LOOP_PROMPT_REFLECTIONS
      ),
    ]);
    const agentId = stage.agentId ?? loop.agentId;
    result = await startAgentExecution(
      {
        userId: loop.userId,
        sessionId: loop.sessionId,
        questId: loop.sessionId,
        query: buildLoopQuery(
          loop.goal,
          loop.memory,
          ticket
            ? {
                item: ticket,
                stages: loop.stages,
                answers: answered.map(event => ({ question: event.reason, note: event.resolution?.note ?? '' })),
                instructions: stage.instructions,
                skills,
              }
            : undefined,
          { directives, overseen: overseen.filter((watched): watched is ILoop => !!watched) },
          desktopStagesOf(loop),
          handoffTargets.filter((target): target is ILoop => !!target),
          reflections
        ),
        model,
        connectionId: HEADLESS_CONNECTION_ID,
        apiKeyInfo: undefined,
        ...(loop.organizationId && { organizationId: loop.organizationId }),
        ...(agentId && { agentId }),
        enabledTools: stage.tools?.length ? stage.tools : loop.tools,
        loopId: loop.id,
        ...(creditCap !== undefined && { creditCap }),
        ...(ticket && {
          workItemId: ticket.id,
          ticketPriority: ticket.priority,
          loopStage: ticket.stage,
          loopAttempt: ticket.runCount,
        }),
        ...(escalated && { escalated: true }),
        beforeDispatch: recordPendingRun(loop, now, admission.iterationCredits, race),
      },
      logger
    );
  } catch (error) {
    // Nothing was started, so the loop may retry next tick. Once an execution exists the lease is left
    // to run out instead, so a failed markDispatched doesn't free the loop for an immediate second run.
    if (ticket) await releaseTicket(ticket, logger);
    await loopRepository.releaseLease(loop.id);
    throw error;
  }

  const executionId = result.ok || result.reason === 'dispatch_failed' ? result.executionId : undefined;
  if (race.lost) return withdrawRacedRun(loop, ticket, executionId, logger);
  if (ticket && !executionId) await releaseTicket(ticket, logger);
  const more = index >= 0 && claimable(loop, ready.slice(index + 1), onlyPriorities).length > 0;
  return settleDispatch(loop, ticket, result, now, logger, more);
}

/**
 * A triage run: shown up to LOOP_TRIAGE_BATCH untriaged tickets, it sets their priorities (or splits them) with the
 * loop ticket tools, which every loop run gets from its `loopId`. It claims no ticket, runs on `triageModel`, and its
 * fold keeps the loop's memory. Its fold sets p2 on any ticket it was shown but left untriaged, so a skipped ticket
 * cannot hold the loop on triage; one that set nothing still folds as idle and backs off.
 */
async function dispatchTriage(
  loop: ILoop,
  untriaged: IWorkItem[],
  now: Date,
  logger: Logger,
  more = false
): Promise<LaneOpened> {
  const model = loop.triageModel ?? loop.model;
  let result: Awaited<ReturnType<typeof startAgentExecution>>;
  const race = { lost: false };
  try {
    const admission = await admit(loop, model, now, logger);
    if (!admission) return false;
    result = await startAgentExecution(
      {
        userId: loop.userId,
        sessionId: loop.sessionId,
        questId: loop.sessionId,
        query: buildTriageQuery(loop, untriaged, desktopStagesOf(loop)),
        model,
        connectionId: HEADLESS_CONNECTION_ID,
        apiKeyInfo: undefined,
        ...(loop.organizationId && { organizationId: loop.organizationId }),
        ...(loop.agentId && { agentId: loop.agentId }),
        enabledTools: [],
        loopId: loop.id,
        loopRunKind: 'triage',
        triageWorkItemIds: untriaged.map(ticket => ticket.id),
        ...(admission.creditCap !== undefined && { creditCap: admission.creditCap }),
        beforeDispatch: recordPendingRun(loop, now, admission.iterationCredits, race),
      },
      logger
    );
  } catch (error) {
    await loopRepository.releaseLease(loop.id);
    throw error;
  }
  if (race.lost) {
    return withdrawRacedRun(
      loop,
      null,
      !result.ok && result.reason === 'dispatch_failed' ? result.executionId : undefined,
      logger
    );
  }
  return settleDispatch(loop, null, result, now, logger, more);
}

/**
 * One interval after the run was due rather than after this tick, so tick jitter does not push an on-time loop a
 * whole tick late every other run. A run more than an interval late counts from now instead.
 */
function nextScheduledRunAt(loop: ILoop, now: Date): Date | null {
  const fromNow = nextIntervalRunAt(loop, now);
  if (!fromNow || !loop.nextRunAt || new Date(loop.nextRunAt) > now) return fromNow;
  const fromDue = nextIntervalRunAt(loop, new Date(loop.nextRunAt))!;
  return fromDue > now ? fromDue : fromNow;
}

/**
 * Puts the created run on the loop under its claim before the executor is invoked. Refuses it if the claim lapsed,
 * or, setting `race.lost`, if a concurrent dispatch of the owner's loops took the all-loops budget meanwhile.
 * When the budget fits only one of two racing dispatches, both re-checks see both reservations and both withdraw:
 * nothing overspends, the loops stay due and retry next tick, and may collide again. That costs delay, not credits.
 */
function recordPendingRun(
  loop: ILoop,
  now: Date,
  iterationCredits: number,
  race: { lost: boolean }
): (executionId: string) => Promise<boolean> {
  const lease = loop.leaseUntil;
  return async executionId => {
    if (!(await userLoopsBudgetHolds(loop.userId, now, iterationCredits))) {
      race.lost = true;
      return false;
    }
    return !lease || loopRepository.recordPendingExecution(loop.id, executionId, lease);
  };
}

/** A run refused on the all-loops budget re-check was never invoked: fail it, free its ticket, leave the loop due. */
async function withdrawRacedRun(
  loop: ILoop,
  ticket: IWorkItem | null,
  executionId: string | undefined,
  logger: Logger
): Promise<false> {
  if (executionId) {
    await agentExecutionRepository
      .markFailedIfActive(executionId, { message: 'Run start was withdrawn.', failureReason: 'abandoned' })
      .catch(error => logger.warn('[Loops] Could not fail a withdrawn run', { executionId, error }));
  }
  if (ticket) await releaseTicket(ticket, logger);
  await loopRepository.releaseLease(loop.id);
  logger.info(`[Loops] Loop ${loop.id} not started: another dispatch took the all-loops budget; retrying next tick`);
  return false;
}

/**
 * Adds a started run to its claimed loop, then links its ticket (after, so a failed link cannot leave the loop free
 * for an overlapping run). False when the claim was lost meanwhile and another dispatch may hold the loop: the run
 * is aborted and its ticket released rather than left running untracked.
 */
async function recordDispatch(
  loop: ILoop,
  ticket: IWorkItem | null,
  executionId: string,
  nextRunAt: Date | null,
  laneHoldAt: Date | undefined,
  logger: Logger
): Promise<boolean> {
  if (await loopRepository.markDispatched(loop.id, executionId, nextRunAt, laneHoldAt, loop.leaseUntil)) {
    if (ticket) await workItemRepository.setExecution(ticket.id, executionId);
    return true;
  }
  logger.warn(`[Loops] Loop ${loop.id} lost its claim before run ${executionId} was recorded; aborting the run`);
  await agentExecutionRepository
    .setAbortFlag(executionId)
    .then(() => agentExecutionRepository.claimExecution(executionId, ['pending', 'running'], 'aborted'))
    .catch(error => logger.warn('[Loops] Could not abort an unrecorded run', { executionId, error }));
  if (ticket) await releaseTicket(ticket, logger);
  return false;
}

/**
 * Records a started run on the loop (and its ticket), or acts on why it did not start. `more`: another ready ticket
 * this loop could claim after this one.
 */
async function settleDispatch(
  loop: ILoop,
  ticket: IWorkItem | null,
  result: Awaited<ReturnType<typeof startAgentExecution>>,
  now: Date,
  logger: Logger,
  more = false
): Promise<LaneOpened> {
  if (result.ok) {
    const free = activeLaneCount(loop) + 1 < loopMaxConcurrent(loop);
    const recorded = await recordDispatch(
      loop,
      ticket,
      result.executionId,
      more && free ? now : nextScheduledRunAt(loop, now),
      more && !free && loopMaxConcurrent(loop) > 1 ? now : undefined,
      logger
    );
    if (!recorded) return false;
    logger.info(`[Loops] Dispatched loop ${loop.id}`, { executionId: result.executionId });
    return more && free ? 'again' : true;
  }

  if (result.reason === 'dispatch_failed' && result.executionId) {
    // The execution doc exists. It may yet run (an unconfirmed self-host HTTP dispatch) or stay
    // pending (a rejected invoke); either way track it rather than risk an overlapping run.
    // Reconcile folds it once terminal or stale, and the loop retries right after.
    // A multi-lane loop waits an interval, so a systemic invoke failure can't fill every lane with pending runs.
    if (!result.dispatchUnconfirmed) {
      // A rejected invoke never runs: fail it now so it neither holds a lane until stale nor counts as active.
      await agentExecutionRepository
        .markFailedIfActive(result.executionId, { message: result.message })
        .catch(error =>
          logger.warn('[Loops] Could not fail a rejected run', { executionId: result.executionId, error })
        );
    }
    const next = loopMaxConcurrent(loop) > 1 ? new Date(now.getTime() + loop.intervalMinutes * MINUTE_MS) : now;
    if (!(await recordDispatch(loop, ticket, result.executionId, next, undefined, logger))) return false;
    logger.warn(`[Loops] Dispatch of loop ${loop.id} unconfirmed; tracking ${result.executionId}`);
    return true;
  }

  if (result.reason === 'concurrent_limit') {
    await loopRepository.holdForCapacity(loop.id, 'user', now);
    logger.info(`[Loops] Loop ${loop.id} not started (${result.reason}); retrying next tick`);
    return false;
  }

  if (result.reason === 'dispatch_failed') {
    // A failed run, so a lasting fault (a misconfigured executor) stops the loop at `error` instead of retrying
    // every tick.
    await loopRepository.recordDispatchFailure(loop.id, result.message);
    await loopRepository.markErroredIfFailing(loop.id, MAX_CONSECUTIVE_FAILURES);
    logger.info(`[Loops] Loop ${loop.id} not started (${result.reason}); retrying next tick`);
    return false;
  }

  // Conditional on 'live' so an owner's pause landing mid-dispatch is not overwritten.
  const parked = await loopRepository.updateForUser(
    loop.id,
    loop.userId,
    { status: 'needs_you', statusReason: result.message, leaseUntil: null },
    'live'
  );
  if (!parked) await loopRepository.releaseLease(loop.id);
  logger.warn(`[Loops] Loop ${loop.id} needs its owner: ${result.reason}`);
  return false;
}
