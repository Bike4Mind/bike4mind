import { randomUUID } from 'node:crypto';
import {
  ModelBackend,
  isFieldGroup,
  type FieldGroup,
  type ICatalogContributor,
  type IDiscoveryJoinCoverage,
  type IDiscoveryRunDetailTotals,
  type DiscoveryRunHost,
  type IDiscoverySourceReport,
  type IModelDiscoveryRun,
  type IModelDiscoveryRunDocument,
  type IModelDiscoveryState,
  type IModelCatalogRow,
  type IModelCatalogRowInput,
  type IModelPrice,
  type IModelPriceInput,
  limitConcurrency,
} from '@bike4mind/common';
import {
  adapterBuildPricedModelIds,
  adapterModelIds,
  adapterPriceLadders,
  adapterPriceTiers,
  adapterScheduledModelIds,
  resolveCatalogRecords,
  resolveSuccessorChain,
  seededModelIds,
  type ResolvedCatalogRecord,
} from '@bike4mind/llm-adapters';
import { PLATFORM_KEY_PROVIDERS } from './credentials';
import { applyAbsence, planAbsence, type AbsencePlan } from './absence';
import { findAbsenceRecoveries, sunsetsReported } from './absenceRecovery';
import { modelListChanges } from './modelListImpact';
import { newPriceFlags, priceFlagHistory, type PriceFlagHistory } from './newPriceFlags';
import { planCatalogWrites, providerSightings, summarizeDiff, type CatalogWritePlan } from './catalogWrite';
import {
  detectListingShrink,
  detectParserRowShifts,
  knownSuccessorFrom,
  planLifecycle,
  planLifecycleSignals,
  type LifecyclePlan,
  type ParserRowShift,
} from './lifecyclePlan';
import {
  consensusPricedModelIds,
  describePriceRows,
  isAdapterLiteralRow,
  perTokenRatesInForce,
  planPriceWrites,
  type PricePlan,
} from './pricePlan';
import type {
  CatalogDiffEntry,
  DiscoveryAutoEnablePolicy,
  DiscoveryAutoRemapPolicy,
  DiscoveryCredentials,
  DiscoveryFetchContext,
  DiscoveryLogger,
  DiscoveryMode,
  DiscoverySource,
  DiscoverySourceOk,
  DroppedSourceRecord,
  LifecycleDateChange,
  LifecycleSuggestion,
  LifecycleTransition,
  LongContextGap,
  ModelDiscoveryAdapters,
  ModelDiscoveryMetrics,
  ModelDiscoveryRunResult,
  PriceFlag,
  PriceOverride,
  PriceSkip,
  ProbedDispatchAnswer,
  RunModelDiscoveryOptions,
  SourceResult,
  SourceSkipReason,
} from './types';

/** One lease for every driver and host: cron, worker, startup and Run now share it. */
export const DISCOVERY_LEASE_KEY = 'model-discovery:lease';

/** Hosted lambda timeout (sec 6.1). Self-host drivers pass their own budget. */
export const DEFAULT_BUDGET_MS = 10 * 60_000;

/** Room inside the budget for the partial commit to finish before the runtime kills us. */
export const GLOBAL_DEADLINE_HEADROOM_MS = 60_000;

export const DEFAULT_SOURCE_DEADLINE_MS = 30_000;

/** Deadline for a source whose fetch is a page walk or a per-model fan-out (sec 6.3). */
export const PAGINATED_SOURCE_DEADLINE_MS = 60_000;

export const DEFAULT_CONCURRENCY = 4;

/**
 * Passes one run may make, the first included.
 *
 * A pass that writes changes what the next one computes: a model appended in
 * pass 1 is a join target in pass 2, and the enrichment and prices that arrive
 * then can promote or sunset it. The run therefore repeats itself until a pass
 * appends nothing, which is what settles a new model inside ONE run instead of
 * one 6h run per step. Steady state is three passes - one that writes, one that
 * writes the join-dependent remainder, one that verifies zero - and the cap is
 * what keeps a source that disagrees with itself on every fetch from turning
 * that into an unbounded loop.
 */
export const MAX_DISCOVERY_PASSES = 4;

/**
 * The retry attempt's own deadline. One retry per source, and it may not cost a
 * second full source deadline: a source is not worth a second run's worth of
 * latency, so the retry only catches the fast-failure class.
 */
export const RETRY_DEADLINE_MS = 2_000;

/** Two stages on the same 6h boundary otherwise hit every provider simultaneously. */
export const DEFAULT_MIN_SOURCE_INTERVAL_MS = 60 * 60_000;

/**
 * Dispatch probes per run. A cap rather than a queue: the models are ordered by
 * how often they have been asked, so the leftovers lead the next run.
 */
export const PROBE_MAX_MODELS_PER_RUN = 8;

/** Lifetime probes per model, after which the id stops taking a budget slot. */
export const PROBE_MAX_ATTEMPTS = 5;

export const PROBE_BUDGET_MS = 90_000;
export const PROBE_CALL_TIMEOUT_MS = 15_000;

/** How far back run reports are read for the interval guard and cached validators. */
const RUN_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** Applied when modelDiscoveryPriceBandPct is unset or unusable (sec 8). */
export const DEFAULT_PRICE_BAND_PCT = 50;

const LOG_PREFIX = '[model-discovery]';

const MAX_LOGGED_FROZEN_PROFILE_IDS = 20;
const MAX_LOGGED_LIST_CHANGES = 20;

/**
 * Dropped records kept on the run document. They are a trace, not a ledger, and
 * a pathological run (a feed that renames every field) can drop thousands, which
 * would put an unbounded array on a document the admin card reads whole.
 */
export const MAX_PERSISTED_DROPPED_RECORDS = 200;

/**
 * Per-model detail kept on the run document, for the same reason: it is a
 * bounded trace on a document the admin reads whole, and a run that touches
 * every model would otherwise put thousands of entries on it.
 */
export const MAX_PERSISTED_RUN_DETAIL = 200;

/** Its own prefix (sec 10) so a flagged price move alarms without a log filter. */
const PRICE_BAND_PREFIX = '[PRICE_BAND]';

/** The repo's existing deprecation prefix, shared with the runtime sunset warnings. */
const SUNSET_PREFIX = '[model-sunset]';

const noopLogger: DiscoveryLogger = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * One discovery run: resolve credentials, fetch every configured source under a
 * bounded budget, merge them into one candidate per model, diff against the rows
 * in force, and persist what changed.
 *
 * Single-flight through a cache lease, bounded by a global deadline with a
 * graceful partial commit, and diff-based so a second run over identical source
 * data writes nothing. In 'report' mode the entire calculation runs and only the
 * run document is written - the diff is reported, never applied.
 */
export async function runModelDiscovery(
  adapters: ModelDiscoveryAdapters,
  options: RunModelDiscoveryOptions
): Promise<ModelDiscoveryRunResult> {
  const logger = adapters.logger ?? noopLogger;
  const now = options.now ?? (() => new Date());
  const { db } = adapters;

  const mode = await readMode(adapters);
  if (!mode.enabled) {
    logger.info(`${LOG_PREFIX} skipped: enableModelDiscovery is off`);
    return skippedResult('disabled', mode.mode, mode.autoEnable);
  }

  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const globalDeadlineMs = Math.max(budgetMs - GLOBAL_DEADLINE_HEADROOM_MS, 1_000);
  // Twice the deadline: a driver killed mid-run must not hold the lease for a
  // window a healthy run could still be inside.
  const leaseTtlMs = 2 * globalDeadlineMs;

  const token = randomUUID();
  const lease = await db.cache.claimDedup(
    DISCOVERY_LEASE_KEY,
    { claimedAt: now().toISOString(), host: options.host, trigger: options.trigger, token },
    leaseTtlMs
  );
  if (!lease.claimed) {
    // Not an error: a concurrent driver is already doing this work. Recording it
    // as a failed run would trip the consecutive-failure alarm on healthy dedup.
    logger.info(`${LOG_PREFIX} skipped: lease held by another run`);
    return skippedResult('lease-held', mode.mode, mode.autoEnable);
  }

  const startedAt = now();
  try {
    return await executeRun(adapters, options, { ...mode, startedAt, globalDeadlineMs, logger, now });
  } finally {
    // Release on EVERY terminal outcome. claimDedup has no release path other
    // than expiry, so a missed delete blocks the next genuine run for the TTL.
    await releaseLease(adapters, token, logger);
  }
}

/**
 * Delete the lease only if it is still ours.
 *
 * A run that overran its TTL (a crash-restart, a stalled container; note the
 * commit phase is deliberately outside globalDeadline) would otherwise delete
 * the lease a healthy successor just claimed and hand a third driver a run that
 * overlaps it. claimDedup returns no fencing token, so the token is carried in
 * the claim payload and checked here. Read-then-delete is not atomic, but it
 * narrows the window from a whole overrunning run to one round trip.
 */
async function releaseLease(adapters: ModelDiscoveryAdapters, token: string, logger: DiscoveryLogger): Promise<void> {
  try {
    const held = await adapters.db.cache.findByKey(DISCOVERY_LEASE_KEY);
    const heldToken = (held?.result as { token?: unknown } | undefined)?.token;
    if (held && heldToken !== token) {
      logger.warn(`${LOG_PREFIX} lease was reclaimed by another run; leaving it alone`);
      return;
    }
    await adapters.db.cache.deleteByKey(DISCOVERY_LEASE_KEY);
  } catch (error) {
    logger.error(`${LOG_PREFIX} failed to release lease: ${describe(error)}`);
  }
}

interface RunContext {
  enabled: boolean;
  mode: DiscoveryMode;
  autoEnable: DiscoveryAutoEnablePolicy;
  autoRemap: DiscoveryAutoRemapPolicy;
  allowEgress: boolean;
  probeNewModels: boolean;
  bandPct: number;
  startedAt: Date;
  globalDeadlineMs: number;
  logger: DiscoveryLogger;
  now: () => Date;
}

async function executeRun(
  adapters: ModelDiscoveryAdapters,
  options: RunModelDiscoveryOptions,
  ctx: RunContext
): Promise<ModelDiscoveryRunResult> {
  const { db, sources } = adapters;
  const env = adapters.env ?? process.env;
  const { logger, startedAt } = ctx;

  // The run document is created up front because every appended row carries its
  // id. 'failed' is the pessimistic placeholder: a run that never reaches the
  // final update must not read as ok or partial. `mode` is written here too: a
  // report-mode run plans writes and lands none by design, so a reader with no
  // mode on the document cannot tell it from a write run whose appends threw.
  const run = await db.discoveryRuns.create({
    startedAt,
    trigger: options.trigger,
    host: options.host,
    status: 'failed',
    mode: ctx.mode,
  } as Omit<IModelDiscoveryRunDocument, 'id' | 'createdAt' | 'updatedAt'>);
  const runId = run.id;

  // A manual run is how an admin checks a key they just saved, so it reads admin
  // settings fresh; scheduled and startup runs keep the cached map.
  const credentials = await adapters.resolveCredentials({ skipCache: options.trigger === 'manual' });
  if (credentials.isSelfHost && !credentials.bedrock) {
    logger.info(
      `${LOG_PREFIX} bedrock skipped: self-host has no BEDROCK_AWS_ACCESS_KEY_ID/BEDROCK_AWS_SECRET_ACCESS_KEY ` +
        '(AWS_* are the MinIO credentials)'
    );
  }
  if (!credentials.isSelfHost) {
    const unkeyed = PLATFORM_KEY_PROVIDERS.filter(provider => !credentials[provider]);
    if (unkeyed.length > 0) {
      logger.warn(
        `${LOG_PREFIX} ${unkeyed.join(', ')} skipped: no platform key in admin settings ` +
          '(anthropicDemoKey / openaiDemoKey), so its catalog is not being watched'
      );
    }
  }
  const history = await recentRunHistory(adapters, startedAt, options.host);
  const minInterval = options.minSourceIntervalMs ?? DEFAULT_MIN_SOURCE_INTERVAL_MS;

  const skippedSources: Array<{ name: string; reason: SourceSkipReason }> = [];
  const attempts: DiscoverySource[] = [];
  const providerSourceNames = new Set<string>();
  for (const source of sources) {
    const reason = skipReasonFor(source, {
      credentials,
      env,
      ctx,
      history,
      minInterval,
      startedAt,
      trigger: options.trigger,
    });
    if (reason) skippedSources.push({ name: source.name, reason });
    else attempts.push(source);
    if (source.kind === 'provider' && reason !== 'not-configured') {
      providerSourceNames.add(source.name);
    }
  }

  const globalDeadline = deadlineSignal(ctx.globalDeadlineMs);
  // The shared limiter rejects a non-positive or fractional cap; discovery has always clamped it
  // to at least 1 and treated NaN as unbounded.
  const requested = options.concurrency ?? DEFAULT_CONCURRENCY;
  const limit = limitConcurrency(Number.isNaN(requested) ? Infinity : Math.max(1, Math.floor(requested)));
  const results = new Map<string, { report: IDiscoverySourceReport; result: SourceResult }>();
  const fetchAll = (batch: readonly DiscoverySource[]): Promise<unknown> =>
    Promise.all(
      batch.map(source =>
        limit(async () => {
          const outcome = await fetchSource(source, {
            credentials,
            env,
            logger,
            startedAt,
            globalSignal: globalDeadline.signal,
            deadlineMs:
              options.sourceDeadlineMsByName?.[source.name] ?? source.deadlineMs ?? DEFAULT_SOURCE_DEADLINE_MS,
            previous: history.validators.get(source.name),
            now: ctx.now,
          });
          // A convergence refetch that fails leaves pass 1's answer standing: its
          // records are already committed, and overwriting the entry would report
          // the source as failed for a run it actually served.
          const committed = results.get(source.name);
          if (committed?.result.ok && !outcome.result.ok) {
            logger.warn(
              `${LOG_PREFIX} source ${source.name} refetch failed: ${outcome.report.error}; ` +
                'keeping the earlier successful fetch for this run'
            );
            return;
          }
          results.set(source.name, outcome);
        })
      )
    );
  const succeeded = (): DiscoverySource[] => attempts.filter(source => results.get(source.name)?.result.ok === true);

  const passes: CompletedPass[] = [];
  const listWrites: ListWriteLog = { written: new Set() };
  let parserShifts: ParserRowShift[] = [];
  try {
    await fetchAll(attempts);

    // A parser whose row count moved is reading a restructured page, so this run
    // trusts nothing that source scraped - suggestions included (sec 5.10).
    // Decided once: only providers parse a rendered page and providers are
    // fetched once, so no later pass has a new row count to compare.
    parserShifts = detectParserRowShifts(parserRowsOf(succeeded(), results), history.parserRows);
    logParserShifts(parserShifts, logger);
    const droppedDocsSources = new Set(parserShifts.map(shift => shift.source));

    // Decided here for the same reason as the parser shift: providers are
    // fetched once, so no later pass has a new listing size to compare.
    const shrunkListings = detectListingShrink(recordCountsOf(succeeded(), results), history.recordCounts);
    for (const source of shrunkListings) {
      logger.warn(
        `${LOG_PREFIX} ${source} listed materially fewer models than last run; not counting absences from it`
      );
    }
    const unauthoritativeSources = new Set(shrunkListings);

    // Before the first pass: planCatalogWrites decides a model's dispatch group
    // once, and a probe that landed after it would only take effect a run later.
    // A throw here must not cost the run its writes.
    const probedProfiles = await runDispatchProbeLeg({
      adapters,
      ctx,
      credentials,
      succeeded: succeeded(),
      results,
      globalSignal: globalDeadline.signal,
    }).catch(error => {
      logger.warn(`${LOG_PREFIX} dispatch probe leg failed: ${describe(error)}`);
      return new Map<string, ProbedDispatchAnswer>();
    });

    // The only sources whose answer this run's own writes can change: an
    // aggregator joins against the catalog. One that was skipped or failed in
    // pass 1 stays out - the convergence loop may not become a way around the
    // interval guard or a second chance for a broken feed.
    const rejoining = succeeded().filter(source => source.kind === 'aggregator');

    for (let pass = 1; pass <= MAX_DISCOVERY_PASSES; pass += 1) {
      if (pass > 1) {
        adapters.refreshCatalogView?.();
        await fetchAll(rejoining);
      }

      const effectiveAt = new Date(startedAt.getTime() + pass - 1);
      const plan = await planPass({
        adapters,
        ctx,
        options,
        runId,
        credentials,
        providerSourceNames,
        probedProfiles,
        succeeded: succeeded(),
        results,
        droppedDocsSources,
        unauthoritativeSources,
        effectiveAt,
        statesBeforeRun: passes[0]?.plan.statesBeforeRun,
        priceRowsAtRunStart: passes[0]?.plan.priceRowsAtRunStart,
        catalogModelIdsAtRunStart: passes[0]?.plan.catalogModelIdsAtRunStart,
      });

      let catalogWrites: AppendOutcome = { appended: 0, failed: 0, landedModelIds: [] };
      let priceWrites: AppendOutcome = { appended: 0, failed: 0, landedModelIds: [] };
      if (ctx.mode === 'write') {
        listWrites.before ??= plan.resolvedInForce;
        catalogWrites = await appendRows(plan.lifecycle.rows, adapters, logger);
        recordListWrites(listWrites, catalogWrites, effectiveAt);
        priceWrites = await appendPriceRows(plan.prices.rows, adapters, logger);
        recordListWrites(listWrites, priceWrites, effectiveAt);
        // Per pass rather than once at the end: recordSuggestion is a
        // same-content overwrite, so a queue item a later pass re-raises costs
        // one redundant write instead of a lost one when a pass throws.
        await recordSuggestions(plan.lifecycle.suggestions, adapters, startedAt, logger);
      }
      const appended = catalogWrites.appended;
      const pricesAppended = priceWrites.appended;
      passes.push({
        plan,
        appended,
        pricesAppended,
        failed: catalogWrites.failed + priceWrites.failed,
      });
      if (pass > 1) {
        logger.info(
          `${LOG_PREFIX} convergence pass ${pass}: appended=${appended} priced=${pricesAppended} ` +
            `after refetching ${rejoining.length} aggregator(s)`
        );
      }

      // A literal row records what the build already trusted, so it cannot change
      // what an aggregator join returns and is not worth another full re-fetch.
      // Counted from what landed: a literal that lost a unique-index race must not
      // cancel out an aggregator row that did.
      const joinRelevantPrices = pricesAppended - (priceWrites.appendedLiteral ?? 0);
      if (ctx.mode !== 'write' || appended + joinRelevantPrices === 0 || globalDeadline.signal.aborted) break;
      if (pass === MAX_DISCOVERY_PASSES) {
        logger.warn(
          `${LOG_PREFIX} convergence capped at ${MAX_DISCOVERY_PASSES} passes while pass ${pass} was still ` +
            `appending (${appended} rows, ${pricesAppended} prices); the remainder settles on the next run`
        );
      }
    }

    // Once per run, after the last pass. Sightings are provider-only and
    // providers are fetched once, so no later pass has anything different to
    // record, and deferring the apply keeps the counters the graduation plan
    // read (statesBeforeRun) valid for every pass.
    if (ctx.mode === 'write') await applyAbsence(passes[0].plan.absence, db.discoveryState, startedAt);
  } catch (error) {
    // Rows that landed before the throw are in force, and a failed run never reports finished.
    await notifyModelListChanges(adapters, listWrites, ctx);
    throw error;
  } finally {
    globalDeadline.cancel();
  }

  const deadlineHit = globalDeadline.signal.aborted;
  const succeededCount = succeeded().length;
  const merged = aggregate(passes);
  // The plan and the writes can disagree: appendRows logs and continues past a
  // throw, so without this a write-mode run that persisted nothing still reports
  // 'ok' with a full metric set. A unique-index skip is deliberately NOT a loss -
  // it means a concurrent driver already wrote that row.
  const writesLost = merged.failed > 0;
  if (writesLost) {
    logger.error(
      `${LOG_PREFIX} run ${runId} lost ${merged.failed} write(s): ` +
        `${merged.appended}/${merged.plannedRows} catalog and ` +
        `${merged.pricesAppended}/${merged.plannedPriceRows} price rows landed`
    );
  }
  const status = runStatus(attempts.length, succeededCount, deadlineHit || writesLost, skippedSources);
  const summary = summarizeDiff(merged.diff);
  const added = [...new Set(summary.added)];
  const promoted = [...new Set(summary.promoted)];
  const deprecated = [...new Set(merged.transitions.map(transition => transition.modelId))];
  // A 'discovered' row is written with autoDisabled, so no picker ever showed it:
  // its sunset belongs in the run report, not in the alarm an operator is paged on.
  const userVisibleDeprecated = [
    ...new Set(
      merged.transitions.filter(transition => transition.from !== 'discovered').map(transition => transition.modelId)
    ),
  ];
  const sourceReports = [...results.values()].map(entry => entry.report);
  const finishedAt = ctx.now();
  const plannedPrices = describePriceRows(merged.priceRows);

  const newFlags = newPriceFlags(
    merged.priceFlags,
    { status, skippedSources, sources: sourceReports },
    history.priceFlags
  );
  logPriceFlags(merged.priceFlags, new Set(newFlags), logger);
  logLifecycle(merged, logger);
  const { frozenProfileIds } = passes[0].plan.absence;
  if (frozenProfileIds.length > 0) {
    logger.warn(
      `${LOG_PREFIX} ${frozenProfileIds.length} Bedrock profile id(s) frozen, foundation id not listed: ` +
        frozenProfileIds.slice(0, MAX_LOGGED_FROZEN_PROFILE_IDS).join(', ') +
        (frozenProfileIds.length > MAX_LOGGED_FROZEN_PROFILE_IDS
          ? ` (+${frozenProfileIds.length - MAX_LOGGED_FROZEN_PROFILE_IDS} more)`
          : '')
    );
  }

  // Before the run document is finalized: an admin waiting on a manual run refetches the model
  // list once the run reports, and must find the caches already moved.
  await notifyModelListChanges(adapters, listWrites, ctx);

  await db.discoveryRuns.update({
    id: runId,
    status,
    finishedAt,
    sources: sourceReports,
    // Uncapped like `sources` it sits beside: at most one entry per configured
    // source, partitioned disjointly from the attempts, so it is bounded by
    // construction.
    skippedSources,
    joinCoverage: merged.joinCoverage,
    unmatchedIds: merged.unmatchedIds,
    frozenProfileIds,
    changes: {
      added,
      promoted,
      deprecated,
      // The plan, not the writes, in both modes - same as `added`.
      // A first row recorded from the build's own literal is not a reprice.
      repriced: [...new Set(merged.priceRows.filter(row => !isAdapterLiteralRow(row)).map(row => row.modelId))],
      // Operator overlaps and price flags are one queue: both are "a human has
      // to look at this model", which is what report mode exists to surface.
      flagged: [...new Set([...summary.operatorConflicts, ...merged.priceFlags.map(flag => flag.modelId)])],
      // The same overlaps on their own, because the merged array cannot say which
      // half of the queue a model came from.
      operatorConflicts: [...new Set(summary.operatorConflicts)],
      plannedRows: merged.plannedRows,
      appendedRows: merged.appended,
      plannedPriceRows: merged.plannedPriceRows,
      appendedPriceRows: merged.pricesAppended,
    },
    passes: passes.length,
    droppedRecords: merged.droppedRecords.slice(0, MAX_PERSISTED_DROPPED_RECORDS),
    // The detail behind the counts above, each array below capped at
    // MAX_PERSISTED_RUN_DETAIL. Without it the admin reads a flag count with no
    // way to learn which models or why.
    priceFlags: merged.priceFlags.slice(0, MAX_PERSISTED_RUN_DETAIL),
    priceRows: plannedPrices.slice(0, MAX_PERSISTED_RUN_DETAIL),
    priceOverrides: merged.priceOverrides.slice(0, MAX_PERSISTED_RUN_DETAIL),
    longContextGaps: merged.longContextGaps.slice(0, MAX_PERSISTED_RUN_DETAIL),
    priceSkips: merged.priceSkips.slice(0, MAX_PERSISTED_RUN_DETAIL),
    lifecycleTransitions: merged.transitions.slice(0, MAX_PERSISTED_RUN_DETAIL),
    catalogDiff: merged.diff.slice(0, MAX_PERSISTED_RUN_DETAIL),
    // What those slices were cut from, so a reader shows "the first 200 of 260"
    // instead of a cap that looks like the whole set. The change-id arrays above
    // are uncapped, so the two would otherwise disagree with no marker anywhere.
    ...truncatedTotals({
      priceFlags: merged.priceFlags.length,
      priceRows: plannedPrices.length,
      priceOverrides: merged.priceOverrides.length,
      longContextGaps: merged.longContextGaps.length,
      priceSkips: merged.priceSkips.length,
      lifecycleTransitions: merged.transitions.length,
      catalogDiff: merged.diff.length,
    }),
  } as Partial<IModelDiscoveryRunDocument>);

  logger.info(
    `${LOG_PREFIX} run ${runId} ${status} mode=${ctx.mode} sources=${succeededCount}/${attempts.length} ` +
      `skipped=${describeSkips(skippedSources)} ` +
      `passes=${passes.length} changes=${merged.diff.length} appended=${merged.appended} ` +
      `dropped=${merged.droppedRecords.length} prices=${merged.priceRows.length} priced=${merged.pricesAppended} ` +
      `flagged=${merged.priceFlags.length} newFlags=${newFlags.length} longContextGaps=${merged.longContextGaps.length} ` +
      `deprecated=${deprecated.length} suggested=${merged.suggestions.length}`
  );

  return {
    outcome: status,
    runId,
    mode: ctx.mode,
    autoEnable: ctx.autoEnable,
    sources: sourceReports,
    skippedSources,
    diff: merged.diff,
    droppedRecords: merged.droppedRecords,
    absence: passes[0].plan.absence,
    prices: {
      rows: plannedPrices,
      flags: merged.priceFlags,
      overrides: merged.priceOverrides,
      longContextGaps: merged.longContextGaps,
    },
    lifecycle: {
      transitions: merged.transitions,
      dateChanges: merged.dateChanges,
      suggestions: merged.suggestions,
      wouldDeprecate: merged.wouldDeprecate,
    },
    metrics: {
      ModelsDiscovered: added.length,
      ModelsPromoted: promoted.length,
      ModelsBlockedByDispatch: [...new Set(summary.blockedByDispatch)].length,
      ModelsDeprecated: userVisibleDeprecated.length,
      PriceRowsAppended: merged.pricesAppended,
      PriceFlagged: merged.priceFlags.length,
      NewPriceFlags: newFlags.length,
      CatalogRowsRejected: merged.rejected,
      DocsParserRowShift: parserShifts.length,
      AggregatorJoinCoverage: Object.fromEntries(
        merged.joinCoverage.map(entry => [entry.aggregator, entry.total === 0 ? 1 : entry.matched / entry.total])
      ),
      SourceFailures: Object.fromEntries(
        [...results.values()].map(entry => [entry.report.name, entry.report.ok ? 0 : 1])
      ),
      RunDuration: finishedAt.getTime() - startedAt.getTime(),
    },
    passes: passes.length,
  };
}

interface ProbeLegInput {
  adapters: ModelDiscoveryAdapters;
  ctx: RunContext;
  credentials: DiscoveryCredentials;
  succeeded: readonly DiscoverySource[];
  results: ReadonlyMap<string, { report: IDiscoverySourceReport; result: SourceResult }>;
  /** The run's deadline, which bounds both the queue and each call in flight. */
  globalSignal: AbortSignal;
}

/**
 * Verify the dispatch group of the OpenAI models this run would otherwise leave
 * for a human. Nothing else can: a wrong toolTransport fails silently, so the
 * only way to know which of OpenAI's two tool conventions a new id takes is to
 * make the model answer (see dispatchProbe.ts).
 *
 * Write mode only, and only for records still 'discovered' with no profile - the
 * same set planCatalogWrites is still allowed to decide for.
 */
async function runDispatchProbeLeg(input: ProbeLegInput): Promise<ReadonlyMap<string, ProbedDispatchAnswer>> {
  const { adapters, ctx, credentials } = input;
  const answers = new Map<string, ProbedDispatchAnswer>();
  const probe = adapters.probeDispatch;
  const apiKey = credentials.openai;
  if (!probe || !apiKey || ctx.mode !== 'write' || !ctx.allowEgress || !ctx.probeNewModels) return answers;

  const sighted = openAiSightings(input.succeeded, input.results);
  if (sighted.size === 0) return answers;

  const { rows } = await adapters.db.catalog.rowsInForceWithRejects(ctx.startedAt);
  // An operator row that owns only `presentation` still makes the model theirs:
  // planCatalogWrites diffs against the non-operator resolution and would hand
  // it a discovery-authored dispatch row without noticing.
  const operatorOwned = new Set(rows.filter(row => row.source === 'operator').map(row => row.modelId));
  const candidates = [...resolveCatalogRecords(rows.filter(row => row.source !== 'operator')).values()]
    .filter(({ modelId, record }) => sighted.has(modelId) && !operatorOwned.has(modelId) && awaitsDispatch(record))
    .map(({ modelId }) => modelId);
  if (candidates.length === 0) return answers;

  const states = new Map(
    (await adapters.db.discoveryState.findByModelIds(candidates)).map(state => [state.modelId, state] as const)
  );
  const attemptsOf = (modelId: string): number => states.get(modelId)?.probeAttempts ?? 0;
  const queue = candidates
    .filter(modelId => attemptsOf(modelId) < PROBE_MAX_ATTEMPTS)
    // Never-attempted first. Without that key one permanently failing id that
    // sorts early takes a slot every run and new models never reach one.
    .sort((a, b) => attemptsOf(a) - attemptsOf(b) || a.localeCompare(b))
    .slice(0, PROBE_MAX_MODELS_PER_RUN);

  // Clamped to the run's deadline, because the budget is checked only BETWEEN
  // models: the last one could start just inside it and then run four live
  // calls (chat, one wrong-token-param retry, responses, then the tool-free chat
  // check), so the overshoot is 4 x PROBE_CALL_TIMEOUT_MS.
  const until = Math.min(ctx.now().getTime() + PROBE_BUDGET_MS, ctx.startedAt.getTime() + ctx.globalDeadlineMs);
  for (const [index, modelId] of queue.entries()) {
    if (ctx.now().getTime() >= until) {
      ctx.logger.info(`${LOG_PREFIX} dispatch probe budget spent; ${queue.length - index} model(s) wait for next run`);
      break;
    }

    // Per model, because the leg's own boundary returns NO answers: one throw
    // from the probe or from the attempt write would otherwise discard every
    // model this run already paid live calls for.
    try {
      const result = await probe(modelId, {
        apiKey,
        fetch: (url, init) => fetch(url, init),
        timeoutMs: PROBE_CALL_TIMEOUT_MS,
        signal: input.globalSignal,
      });

      if (result.retryable) {
        // The upstream, not the model: probing the rest of the queue against a
        // rate-limited or unhealthy endpoint buys nothing and costs the budget.
        // No attempt is charged for it either - PROBE_MAX_ATTEMPTS is a lifetime
        // budget the state model only ever increments, so a 429 or a truncated
        // reasoning reply would otherwise exclude the model after five runs.
        ctx.logger.warn(
          `${LOG_PREFIX} dispatch probe of ${modelId} hit a retryable upstream; leg stopped for this run`
        );
        break;
      }

      if (result.answer) {
        answers.set(modelId, result.answer);
        const profile = result.answer.dispatchProfile;
        const verified = result.answer.maxTokensParamVerified;
        ctx.logger.info(
          `${LOG_PREFIX} probed ${modelId}: ${profile?.toolTransport} tool transport, ${profile?.maxTokensParam}${
            verified ? '' : ' (unverified, not written)'
          }`
        );
        if (verified) continue;
      }

      // A verdict about the model, usable or not: no answer at all, or one whose
      // maxTokensParam no call confirmed. Both leave the model without a profile
      // and back in next run's queue, so the attempt budget is what bounds it.
      await adapters.db.discoveryState.recordProbeAttempt(modelId);
    } catch (error) {
      ctx.logger.warn(
        `${LOG_PREFIX} dispatch probe of ${modelId} failed: ${describe(error)}; leg stopped for this run`
      );
      break;
    }
  }

  return answers;
}

/** Ids a provider source listed as OpenAI-backed THIS run. */
function openAiSightings(
  succeeded: readonly DiscoverySource[],
  results: ReadonlyMap<string, { report: IDiscoverySourceReport; result: SourceResult }>
): ReadonlySet<string> {
  const sighted = new Set<string>();
  for (const source of succeeded) {
    if (source.kind !== 'provider') continue;
    const ok = results.get(source.name)?.result as DiscoverySourceOk;
    for (const record of ok.records ?? []) {
      if (record.patch?.backend === ModelBackend.OpenAI) sighted.add(record.modelId);
    }
  }
  return sighted;
}

/** A record the catalog holds but cannot dispatch, and that discovery may still decide. */
function awaitsDispatch(record: Record<string, unknown>): boolean {
  if (record.backend !== ModelBackend.OpenAI || record.type !== 'text' || record.dispatchProfile) return false;
  const lifecycle = record.lifecycle;
  const status = typeof lifecycle === 'object' && lifecycle !== null ? (lifecycle as { status?: unknown }).status : '';
  return status === 'discovered';
}

interface PassInput {
  adapters: ModelDiscoveryAdapters;
  ctx: RunContext;
  options: RunModelDiscoveryOptions;
  runId: string;
  credentials: DiscoveryCredentials;
  providerSourceNames: ReadonlySet<string>;
  /** The sources whose fetch succeeded, in registration order. */
  succeeded: readonly DiscoverySource[];
  results: ReadonlyMap<string, { report: IDiscoverySourceReport; result: SourceResult }>;
  /** Dispatch groups the probe leg verified this run, keyed by model id. */
  probedProfiles: ReadonlyMap<string, ProbedDispatchAnswer>;
  /** Sources whose docs-derived signals this run drops, decided from pass 1. */
  droppedDocsSources: ReadonlySet<string>;
  /** Sources whose listing shrank this run; they enrich but claim no backend. */
  unauthoritativeSources: ReadonlySet<string>;
  /**
   * When this pass's rows take effect: the run's startedAt plus one millisecond
   * per pass. Both collections hold (modelId[, unit], effectiveFrom) unique and
   * the read path keeps the newest row per (modelId, source), so a second row
   * for the same model at the same instant would be refused by the index - and
   * invisible to the merge even if it were not.
   */
  effectiveAt: Date;
  /** Pass 1's read; see LifecyclePlanInput.statesBeforeRun for why it is read once. */
  statesBeforeRun?: ReadonlyMap<string, IModelDiscoveryState>;
  /** Pass 1's price read, which the band measures against; see PricePlanInput.baselineRowsInForce. */
  priceRowsAtRunStart?: readonly IModelPrice[];
  /** Pass 1's catalog ids: a model a later pass sees only because pass 1 added it is still new. */
  catalogModelIdsAtRunStart?: ReadonlySet<string>;
}

interface PassPlan {
  catalog: CatalogWritePlan;
  /** Every model's merged record as the runtime saw it when this pass planned, operator rows included. */
  resolvedInForce: ReadonlyMap<string, ResolvedCatalogRecord>;
  prices: PricePlan;
  lifecycle: LifecyclePlan;
  absence: AbsencePlan;
  statesBeforeRun: ReadonlyMap<string, IModelDiscoveryState>;
  priceRowsAtRunStart: readonly IModelPrice[];
  catalogModelIdsAtRunStart: ReadonlySet<string>;
  joinCoverage: IDiscoveryJoinCoverage[];
  unmatchedIds: string[];
  rejected: number;
  /** Whether an aggregator contributed: the join coverage of a pass without one says nothing. */
  ranAggregators: boolean;
}

interface CompletedPass {
  plan: PassPlan;
  appended: number;
  pricesAppended: number;
  /** Appends that THREW. A unique-index skip is not one; see appendRows. */
  failed: number;
}

/** What this run's writes put in force, recorded as each append lands so a later throw cannot lose it. */
interface ListWriteLog {
  written: Set<string>;
  /** The catalog as the first write-mode pass planned against it. */
  before?: ReadonlyMap<string, ResolvedCatalogRecord>;
  lastWriteAt?: Date;
}

function recordListWrites(log: ListWriteLog, outcome: AppendOutcome, effectiveAt: Date): void {
  if (outcome.landedModelIds.length === 0) return;
  for (const modelId of outcome.landedModelIds) log.written.add(modelId);
  log.lastWriteAt = effectiveAt;
}

/**
 * One pass: merge the sources that succeeded, diff them against the rows in
 * force AS OF this pass, and return everything the run would write.
 *
 * Reads the database and writes nothing, so report mode is this same
 * calculation with the caller declining to persist it - and so a second pass
 * over what the first one wrote proposes only what is genuinely still missing.
 */
async function planPass(input: PassInput): Promise<PassPlan> {
  const { adapters, ctx, options, runId, credentials, results, succeeded, effectiveAt } = input;
  const { db } = adapters;

  const contributions = succeeded.map(source => ({
    name: source.name,
    kind: source.kind,
    records: (results.get(source.name)?.result as DiscoverySourceOk).records ?? [],
  }));
  const { rows: storedInForce, rejected } = await db.catalog.rowsInForceWithRejects(effectiveAt);
  const staticModelIds = await adapterModelIds();
  // Static models with no row are in the catalog too: counting them as new lets one aggregator sunset them.
  const catalogModelIdsAtRunStart =
    input.catalogModelIdsAtRunStart ?? new Set([...staticModelIds, ...storedInForce.map(row => row.modelId)]);
  const signals = planLifecycleSignals({
    contributions,
    droppedDocsSources: input.droppedDocsSources,
    catalogModelIds: catalogModelIdsAtRunStart,
  });
  // A model sighted again after an absence-only deprecation, with no sunset this run would apply to it,
  // is planned as if the graduation never happened, so no transition or alarm fires for it.
  const recoveries = await findAbsenceRecoveries(
    storedInForce,
    {
      sighted: providerSightings(signals.contributions),
      sunsets: sunsetsReported(signals, effectiveAt.toISOString().slice(0, 10)),
    },
    db.catalog,
    ctx.logger
  );
  const recovered = new Map(recoveries.map(recovery => [recovery.modelId, recovery.row] as const));
  const inForce = storedInForce.map(row => (row.source === 'discovery' && recovered.get(row.modelId)) || row);
  for (const recovery of recoveries) {
    ctx.logger.info(
      `${LOG_PREFIX} ${recovery.modelId} sighted again; undoing its absence deprecation of ` +
        recovery.graduatedAt.toISOString()
    );
  }
  const base = resolveCatalogRecords(inForce.filter(row => row.source !== 'operator'));
  // The catalog as the runtime sees it. The catalog plan diffs against `base` so
  // it can never propose over an operator row, but the lifecycle constraints
  // have to read what an operator decided (sec 8 auto-remap).
  const resolvedInForce = resolveCatalogRecords(inForce);
  const resolvedAtPassStart = recoveries.length > 0 ? resolveCatalogRecords(storedInForce) : resolvedInForce;
  const operatorOwnedModelIds = new Set(inForce.filter(row => row.source === 'operator').map(row => row.modelId));
  const presentationOwnedElsewhere = presentationOwnedOutsideDiscovery(inForce, staticModelIds);
  const priorDiscoveryGroups = discoveryGroupsInForce(inForce);
  const priorContributors = discoveryContributorsInForce(inForce);

  // Only a provider listing carries authority over a backend; types.ts:128-133
  // says aggregators must never claim it, and this is where that stops being a
  // doc-only invariant. Read before the catalog plan because the plan needs it:
  // a backend nobody listed leaves the aggregators as the only voice, and they
  // are gap-fill for it rather than authoritative.
  const coveredBackends = new Set<string>();
  for (const source of succeeded) {
    if (source.kind !== 'provider' || input.unauthoritativeSources.has(source.name)) continue;
    const ok = results.get(source.name)?.result as DiscoverySourceOk;
    for (const backend of ok.authoritativeFor ?? []) coveredBackends.add(backend);
  }

  const priceRowsInForce = await db.prices.rowsInForce(effectiveAt);
  // A price the catalog already holds satisfies the promotion predicate, so a
  // model priced by an earlier run (or by an operator) is not re-blocked as
  // unpriced on a run where no source happened to quote it. A price the build
  // ships in an adapter literal counts the same way: it has the seed's
  // provenance but does not depend on a seed having been applied, and it is the
  // only trusted price a provider with no listing prices (Moonshot) has until two
  // aggregators agree.
  const adapterTiers = await adapterPriceTiers();
  const knownPricedModelIds = new Set([
    ...priceRowsInForce.filter(row => row.unit === 'per_token').map(row => row.modelId),
    ...adapterTiers.keys(),
    ...(options.knownPricedModelIds ?? []),
  ]);

  const catalog = planCatalogWrites({
    contributions: signals.contributions,
    resolveDispatch: adapters.resolveDispatch,
    probedProfiles: input.probedProfiles,
    base,
    inForce: resolvedInForce,
    coveredBackends,
    priorDiscoveryGroups,
    priorContributors,
    providerUndated: signals.providerUndated,
    providerSourceNames: input.providerSourceNames,
    operatorOwnedModelIds,
    staticModelIds,
    presentationOwnedElsewhere,
    credentials,
    policy: ctx.autoEnable,
    knownPricedModelIds,
    consensusPricedModelIds: consensusPricedModelIds(contributions),
    buildPricedModelIds: await adapterBuildPricedModelIds(),
    runStartedAt: effectiveAt,
    runId,
  });

  for (const source of succeeded) {
    const r = results.get(source.name)?.result;
    if (r?.ok) catalog.dropped.push(...(r.dropped ?? []));
  }

  const priceRowsAtRunStart = input.priceRowsAtRunStart ?? priceRowsInForce;
  const prices = planPriceWrites({
    contributions,
    rowsInForce: priceRowsInForce,
    baselineRowsInForce: priceRowsAtRunStart,
    // The models this run adds are known too: a new model's first price row
    // lands in the same run as the catalog row that makes it a model at all.
    knownModelIds: new Set([...base.keys(), ...operatorOwnedModelIds, ...catalog.rows.map(row => row.modelId)]),
    adapterTiers,
    adapterLadders: await adapterPriceLadders(),
    scheduledModelIds: await adapterScheduledModelIds(),
    bandPct: ctx.bandPct,
    runStartedAt: effectiveAt,
  });

  const absence = planAbsence({ coveredBackends, sightedModelIds: catalog.sightedModelIds, base });

  // Read BEFORE applyAbsence: planLifecycle adds this run's miss itself, so the
  // counters it reads must not already include it (the ordering invariant).
  const statesBeforeRun =
    input.statesBeforeRun ??
    new Map((await db.discoveryState.findByModelIds(absence.missed)).map(state => [state.modelId, state] as const));

  const lifecycle = planLifecycle({
    catalogPlan: catalog,
    base,
    resolvedInForce,
    docs: signals.docs,
    aggregatorSunsets: signals.aggregatorSunsets,
    missed: absence.missed,
    statesBeforeRun,
    ratesInForce: perTokenRatesInForce(priceRowsInForce),
    priorDiscoveryGroups,
    priorContributors,
    knownSuccessor: knownSuccessorFrom(resolveSuccessorChain),
    autoRemap: ctx.autoRemap,
    operatorOwnedModelIds,
    staticModelIds,
    absenceRecoveries: recoveries,
    runStartedAt: effectiveAt,
    runId,
  });

  return {
    catalog,
    resolvedInForce: resolvedAtPassStart,
    prices,
    lifecycle,
    absence,
    statesBeforeRun,
    priceRowsAtRunStart,
    catalogModelIdsAtRunStart,
    joinCoverage: computeJoinCoverage(contributions, base),
    unmatchedIds: unmatchedIds(contributions, base),
    rejected,
    ranAggregators: contributions.some(contribution => contribution.kind === 'aggregator'),
  };
}

interface RunAggregate {
  diff: CatalogDiffEntry[];
  droppedRecords: DroppedSourceRecord[];
  priceRows: IModelPriceInput[];
  priceFlags: PriceFlag[];
  priceOverrides: PriceOverride[];
  longContextGaps: LongContextGap[];
  priceSkips: PriceSkip[];
  transitions: LifecycleTransition[];
  dateChanges: LifecycleDateChange[];
  suggestions: LifecycleSuggestion[];
  wouldDeprecate: string[];
  joinCoverage: IDiscoveryJoinCoverage[];
  unmatchedIds: string[];
  rejected: number;
  appended: number;
  pricesAppended: number;
  /** What the passes planned, against `appended`; both are persisted on the run. */
  plannedRows: number;
  plannedPriceRows: number;
  /** Appends that threw across every pass. Nonzero degrades the run to 'partial'. */
  failed: number;
}

/**
 * Every pass as one report. The write plans concatenate - each pass proposes
 * only what the pass before it did not already write - while the queues a pass
 * did NOT settle (flags, refusals, suggestions) are re-raised verbatim by every
 * pass and collapse to one item each, newest kept.
 */
function aggregate(passes: readonly CompletedPass[]): RunAggregate {
  const plans = passes.map(pass => pass.plan);
  const last = plans[plans.length - 1];
  // The settled universe: a join measured before this run's own writes would
  // report coverage against a catalog that no longer exists.
  const joined = [...plans].reverse().find(plan => plan.ranAggregators) ?? last;

  return {
    // One entry per model rather than one per pass, or the admin UI reads a model
    // three passes touched as three separate changes.
    diff: mergeDiff(plans.flatMap(plan => plan.lifecycle.diff)),
    droppedRecords: lastPerKey(
      plans.flatMap(plan => [...plan.catalog.dropped, ...plan.lifecycle.dropped]),
      dropped => `${dropped.source} ${dropped.modelId} ${dropped.reason}`
    ),
    priceRows: plans.flatMap(plan => plan.prices.rows),
    priceFlags: lastPerKey(
      plans.flatMap(plan => plan.prices.flags),
      flag => `${flag.modelId} ${flag.kind}`
    ),
    // One per model, newest kept. A pass whose append threw leaves the row out
    // of force, so the next pass re-plans that model and produces the same
    // override again - and two identical entries would read as two mirrors.
    priceOverrides: lastPerKey(
      plans.flatMap(plan => plan.prices.overrides),
      override => override.modelId
    ),
    // Same reason: every pass re-plans a flat row and re-raises its gap.
    longContextGaps: lastPerKey(
      plans.flatMap(plan => plan.prices.longContextGaps),
      gap => gap.modelId
    ),
    priceSkips: lastPerKey(
      plans.flatMap(plan => plan.prices.skipped),
      skip => `${skip.modelId} ${skip.reason}`
    ),
    transitions: plans.flatMap(plan => plan.lifecycle.transitions),
    dateChanges: plans.flatMap(plan => plan.lifecycle.dateChanges),
    suggestions: lastPerKey(
      plans.flatMap(plan => plan.lifecycle.suggestions),
      suggestion => `${suggestion.modelId} ${suggestion.source}`
    ),
    wouldDeprecate: plans.flatMap(plan => plan.lifecycle.wouldDeprecate),
    joinCoverage: joined.joinCoverage,
    unmatchedIds: joined.unmatchedIds,
    // The settled read too: a row this run appended is one the count covers.
    rejected: last.rejected,
    appended: passes.reduce((total, pass) => total + pass.appended, 0),
    pricesAppended: passes.reduce((total, pass) => total + pass.pricesAppended, 0),
    plannedRows: plans.reduce((total, plan) => total + plan.lifecycle.rows.length, 0),
    plannedPriceRows: plans.reduce((total, plan) => total + plan.prices.rows.length, 0),
    failed: passes.reduce((total, pass) => total + pass.failed, 0),
  };
}

/**
 * One entry per model across every pass. The newest pass wins on content, but
 * `kind` and `promoted` are sticky: the pass that ADDED a model is pass 1 and
 * every later pass reports it as an update, so taking the newest wholesale would
 * lose the addition and the promotion from the run's own metrics.
 */
function mergeDiff(entries: readonly CatalogDiffEntry[]): CatalogDiffEntry[] {
  const byModel = new Map<string, CatalogDiffEntry>();
  for (const entry of entries) {
    const held = byModel.get(entry.modelId);
    byModel.set(
      entry.modelId,
      held
        ? {
            ...entry,
            kind: held.kind,
            promoted: held.promoted || entry.promoted,
            ownedGroups: [...new Set([...held.ownedGroups, ...entry.ownedGroups])],
            changedKeys: [...new Set([...held.changedKeys, ...entry.changedKeys])].sort(),
          }
        : entry
    );
  }
  return [...byModel.values()];
}

/** One entry per key, the last writer's, in first-seen order. */
function lastPerKey<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(keyOf(item), item);
  return [...byKey.values()];
}

/**
 * The `detailTotals` patch, or nothing when every array fit inside the cap. Only
 * the truncated ones are recorded: a total equal to what is stored says nothing,
 * and omitting the field keeps an ordinary run's document as it was.
 */
function truncatedTotals(counts: Required<IDiscoveryRunDetailTotals>): { detailTotals?: IDiscoveryRunDetailTotals } {
  const totals: IDiscoveryRunDetailTotals = {};
  for (const [key, total] of Object.entries(counts) as Array<[keyof IDiscoveryRunDetailTotals, number]>) {
    if (total > MAX_PERSISTED_RUN_DETAIL) totals[key] = total;
  }
  return Object.keys(totals).length > 0 ? { detailTotals: totals } : {};
}

async function appendRows(
  rows: readonly IModelCatalogRowInput[],
  adapters: ModelDiscoveryAdapters,
  logger: DiscoveryLogger
): Promise<AppendOutcome> {
  let appended = 0;
  let failed = 0;
  const landedModelIds: string[] = [];
  for (const row of rows) {
    try {
      // A null return is the unique-index race: another driver already wrote
      // this model for this run window, so it is a skip and not a failure. It is
      // logged all the same - the plan did not expect it, and a row this run
      // computed never landed.
      if (await adapters.db.catalog.append(row)) {
        appended += 1;
        landedModelIds.push(row.modelId);
      } else {
        logger.warn(`${LOG_PREFIX} append skipped for ${row.modelId}: a row already holds this run's timestamp`);
      }
    } catch (error) {
      failed += 1;
      logger.error(`${LOG_PREFIX} append failed for ${row.modelId}: ${describe(error)}`);
    }
  }
  return { appended, failed, landedModelIds };
}

/** Appends that landed against appends that THREW; a unique-index skip is neither. */
interface AppendOutcome {
  appended: number;
  failed: number;
  landedModelIds: string[];
  /** Of `appended`, the rows recorded from an adapter literal. Set by appendPriceRows only. */
  appendedLiteral?: number;
}

async function appendPriceRows(
  rows: readonly IModelPriceInput[],
  adapters: ModelDiscoveryAdapters,
  logger: DiscoveryLogger
): Promise<AppendOutcome> {
  let appended = 0;
  let appendedLiteral = 0;
  let failed = 0;
  const landedModelIds: string[] = [];
  for (const row of rows) {
    try {
      if (await adapters.db.prices.append(row)) {
        appended += 1;
        landedModelIds.push(row.modelId);
        if (isAdapterLiteralRow(row)) appendedLiteral += 1;
      }
    } catch (error) {
      // Unlike the catalog, ModelPrice surfaces its unique index as a thrown
      // E11000: another driver already priced this model for this run window,
      // which is a skip. Everything else is a real failure worth a log line.
      if (isDuplicateKey(error)) continue;
      failed += 1;
      logger.error(`${LOG_PREFIX} price append failed for ${row.modelId}: ${describe(error)}`);
    }
  }
  return { appended, failed, appendedLiteral, landedModelIds };
}

/**
 * Tell the driver when this run's writes changed what a model picker lists (see modelListImpact.ts).
 * A run that landed nothing, which is most of them, returns before the catalog re-read.
 */
async function notifyModelListChanges(
  adapters: ModelDiscoveryAdapters,
  writes: ListWriteLog,
  ctx: RunContext
): Promise<void> {
  const { logger } = ctx;
  const { written, before, lastWriteAt } = writes;
  if (written.size === 0 || !adapters.onModelListChanged) return;

  let changed: string[];
  try {
    if (!before || !lastWriteAt) throw new Error('no pre-run catalog view recorded');
    const { rows } = await adapters.db.catalog.rowsInForceWithRejects(
      new Date(Math.max(ctx.now().getTime(), lastWriteAt.getTime()))
    );
    changed = modelListChanges({
      writtenModelIds: written,
      staticModelIds: await seededModelIds(),
      before,
      after: resolveCatalogRecords(rows),
    });
  } catch (error) {
    // Unknown counts as changed: a needless refetch is cheap, a model missing from the picker is not.
    logger.warn(
      `${LOG_PREFIX} catalog re-read failed; refreshing model lists for every written model: ${describe(error)}`
    );
    changed = [...written];
  }
  if (changed.length === 0) {
    logger.info(`${LOG_PREFIX} wrote rows only for models no list shows; model lists left as they were`);
    return;
  }
  try {
    await adapters.onModelListChanged();
    logger.info(
      `${LOG_PREFIX} model lists refreshed for ${changed.length} model(s): ${changed.slice(0, MAX_LOGGED_LIST_CHANGES).join(', ')}` +
        (changed.length > MAX_LOGGED_LIST_CHANGES ? ` (+${changed.length - MAX_LOGGED_LIST_CHANGES} more)` : '')
    );
  } catch (error) {
    logger.error(`${LOG_PREFIX} model-list refresh failed: ${describe(error)}`);
  }
}

const isDuplicateKey = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 11000 || describe(error).includes('E11000');

function logPriceFlags(flags: readonly PriceFlag[], newFlags: ReadonlySet<PriceFlag>, logger: DiscoveryLogger): void {
  for (const flag of flags) {
    const prefix = flag.kind === 'band-exceeded' ? PRICE_BAND_PREFIX : LOG_PREFIX;
    logger.warn(`${prefix} ${flag.modelId} ${flag.kind}${newFlags.has(flag) ? ' (new)' : ''}: ${flag.detail}`);
  }
}

/**
 * Persist the queue items. Best-effort per model: a suggestion is advisory, and
 * losing one must not fail a run that already committed its catalog rows.
 */
async function recordSuggestions(
  suggestions: readonly LifecycleSuggestion[],
  adapters: ModelDiscoveryAdapters,
  at: Date,
  logger: DiscoveryLogger
): Promise<void> {
  for (const suggestion of suggestions) {
    try {
      await adapters.db.discoveryState.recordSuggestion(
        suggestion.modelId,
        {
          status: suggestion.status,
          deprecationDate: suggestion.deprecationDate,
          retirementDate: suggestion.retirementDate,
          replacedBy: suggestion.replacedBy,
          source: suggestion.source,
          detail: suggestion.detail,
        },
        at
      );
    } catch (error) {
      logger.error(`${LOG_PREFIX} suggestion for ${suggestion.modelId} failed: ${describe(error)}`);
    }
  }
}

function logLifecycle(
  lifecycle: Pick<LifecyclePlan, 'transitions' | 'dateChanges' | 'suggestions'>,
  logger: DiscoveryLogger
): void {
  const { transitions, dateChanges, suggestions } = lifecycle;
  for (const transition of transitions) {
    const dates = [
      transition.deprecationDate && `deprecated ${transition.deprecationDate}`,
      transition.retirementDate && `retired ${transition.retirementDate}`,
      transition.replacedBy && `replacedBy ${transition.replacedBy}`,
    ].filter(Boolean);
    logger.warn(
      `${SUNSET_PREFIX} ${transition.modelId} ${transition.from ?? 'unknown'} -> ${transition.to} ` +
        `via ${transition.signal} signal${dates.length > 0 ? ` (${dates.join(', ')})` : ''}`
    );
  }
  // Same prefix as a transition: a future deprecationDate hides the model on the
  // day it passes, so it is a sunset an operator has to see coming.
  for (const change of dateChanges) {
    logger.warn(
      `${SUNSET_PREFIX} ${change.modelId} stays ${change.status} but its dates moved via ${change.signal} signal: ` +
        `deprecation ${change.previousDeprecationDate ?? 'none'} -> ${change.deprecationDate ?? 'none'}, ` +
        `retirement ${change.previousRetirementDate ?? 'none'} -> ${change.retirementDate ?? 'none'}`
    );
  }
  for (const suggestion of suggestions) {
    logger.info(`${LOG_PREFIX} ${suggestion.modelId} suggestion from ${suggestion.source}: ${suggestion.detail}`);
  }
}

function logParserShifts(shifts: readonly ParserRowShift[], logger: DiscoveryLogger): void {
  for (const shift of shifts) {
    logger.warn(
      `${LOG_PREFIX} ${shift.source} parser "${shift.parser}" returned ${shift.current} rows against ` +
        `${shift.previous} last run; dropping that source's docs-derived signals this run`
    );
  }
}

/**
 * The groups the discovery row in force claims, per model. rowsInForce is
 * newest-first and holds one non-operator row per (modelId, source), so the
 * first discovery row seen for a model is the one an appended row supersedes.
 * Exported with its contributors sibling: anything replaying a stored catalog
 * into planCatalogWrites needs the same two maps this run derives.
 */
export function discoveryGroupsInForce(rows: readonly IModelCatalogRow[]): Map<string, FieldGroup[]> {
  const groups = new Map<string, FieldGroup[]>();
  for (const row of rows) {
    if (row.source !== 'discovery' || groups.has(row.modelId)) continue;
    groups.set(row.modelId, row.ownedGroups.filter(isFieldGroup));
  }
  return groups;
}

/**
 * Models whose presentation group a seed or operator row, or an adapter literal,
 * already supplies; planCatalogWrites leaves their feed-claimable fields alone.
 */
export function presentationOwnedOutsideDiscovery(
  rows: readonly IModelCatalogRow[],
  adapterIds: ReadonlySet<string>
): Set<string> {
  const owned = new Set(adapterIds);
  for (const row of rows) {
    if (row.source !== 'discovery' && row.ownedGroups.includes('presentation')) owned.add(row.modelId);
  }
  return owned;
}

/** Contributors on that same superseded row, so a re-claimed group keeps its provenance. */
export function discoveryContributorsInForce(rows: readonly IModelCatalogRow[]): Map<string, ICatalogContributor[]> {
  const contributors = new Map<string, ICatalogContributor[]>();
  for (const row of rows) {
    if (row.source !== 'discovery' || contributors.has(row.modelId)) continue;
    const known = (row.contributors ?? []).flatMap(entry =>
      isFieldGroup(entry.group) ? [{ group: entry.group, source: entry.source }] : []
    );
    contributors.set(row.modelId, known);
  }
  return contributors;
}

/** This run's record count per PROVIDER source, for the run-over-run comparison. */
function recordCountsOf(
  succeeded: readonly DiscoverySource[],
  results: ReadonlyMap<string, { result: SourceResult }>
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const source of succeeded) {
    if (source.kind !== 'provider') continue;
    const records = (results.get(source.name)?.result as DiscoverySourceOk).records;
    if (records) counts.set(source.name, records.length);
  }
  return counts;
}

/** This run's parser row counts per source, for the run-over-run comparison. */
function parserRowsOf(
  succeeded: readonly DiscoverySource[],
  results: ReadonlyMap<string, { result: SourceResult }>
): Map<string, Record<string, number>> {
  const counts = new Map<string, Record<string, number>>();
  for (const source of succeeded) {
    const parserRows = (results.get(source.name)?.result as DiscoverySourceOk).parserRows;
    if (parserRows) counts.set(source.name, parserRows);
  }
  return counts;
}

interface FetchArgs {
  credentials: DiscoveryCredentials;
  env: DiscoveryFetchContext['env'];
  logger: DiscoveryLogger;
  startedAt: Date;
  globalSignal: AbortSignal;
  deadlineMs: number;
  previous?: { etag?: string; contentHash?: string };
  now: () => Date;
}

async function fetchSource(
  source: DiscoverySource,
  args: FetchArgs
): Promise<{ report: IDiscoverySourceReport; result: SourceResult }> {
  const begunAt = args.now().getTime();
  const first = await attempt(source, args, args.deadlineMs);
  const result =
    first.ok || args.globalSignal.aborted
      ? first
      : await attempt(source, args, Math.min(RETRY_DEADLINE_MS, args.deadlineMs));

  const report: IDiscoverySourceReport = {
    name: source.name,
    ok: result.ok,
    durationMs: Math.max(args.now().getTime() - begunAt, 0),
    ...(result.ok
      ? {
          httpStatus: result.httpStatus,
          etag: result.etag,
          contentHash: result.contentHash,
          parserRows: result.parserRows,
          recordCount: result.records?.length,
        }
      : { httpStatus: result.httpStatus, error: result.error ?? 'source reported failure' }),
  };
  if (!result.ok) args.logger.warn(`${LOG_PREFIX} source ${source.name} failed: ${report.error}`);
  return { report, result };
}

async function attempt(source: DiscoverySource, args: FetchArgs, deadlineMs: number): Promise<SourceResult> {
  const deadline = deadlineSignal(deadlineMs);
  const signal = AbortSignal.any([args.globalSignal, deadline.signal]);
  const ctx: DiscoveryFetchContext = {
    credentials: args.credentials,
    env: args.env,
    signal,
    deadlineAt: new Date(args.now().getTime() + deadlineMs),
    logger: args.logger,
    runStartedAt: args.startedAt,
    previous: args.previous,
  };
  try {
    // Raced against the signal: aborting is a request, and a source that ignores
    // it would otherwise hold the whole run open past the global deadline.
    return await Promise.race([source.fetch(ctx), abortRejection(signal)]);
  } catch (error) {
    return { ok: false, error: describe(error) };
  } finally {
    deadline.cancel();
  }
}

function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) return reject(new Error('deadline exceeded'));
    signal.addEventListener('abort', () => reject(new Error('deadline exceeded')), { once: true });
  });
}

function deadlineSignal(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // Never keep a lambda or a test worker alive waiting for a deadline that no
  // longer has anything to cancel.
  if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

interface SkipArgs {
  credentials: DiscoveryCredentials;
  env: DiscoveryFetchContext['env'];
  ctx: RunContext;
  history: RunHistory;
  minInterval: number;
  startedAt: Date;
  trigger: RunModelDiscoveryOptions['trigger'];
}

function skipReasonFor(source: DiscoverySource, args: SkipArgs): SourceSkipReason | null {
  // Egress gates EVERY network source, provider APIs included: an operator who
  // forbids egress means it.
  if (!args.ctx.allowEgress) return 'egress-disabled';
  if (!source.isConfigured(args.credentials, args.env)) return 'not-configured';
  // The freshness guard exists to keep two scheduled stages off the same
  // provider on the same 6h boundary. An operator standing at Run now is asking
  // for a fetch, and an empty run is the button reading as broken.
  if (args.trigger === 'manual') return null;
  const lastOk = args.history.lastOkAt.get(source.name);
  if (lastOk && args.startedAt.getTime() - lastOk.getTime() < args.minInterval) return 'recently-fetched';
  return null;
}

interface RunHistory {
  /** Newest successful fetch per source, across every host. */
  lastOkAt: Map<string, Date>;
  /** Newest cached validators per source, for conditional GETs. */
  validators: Map<string, { etag?: string; contentHash?: string }>;
  /** Newest row count of each parser per source, for the docs-parser shift guard. */
  parserRows: Map<string, Record<string, number>>;
  /** Newest listing size per source, for the provider-listing shrink guard. */
  recordCounts: Map<string, number>;
  /** What this run's price flags are compared with; same host only. */
  priceFlags: PriceFlagHistory;
}

async function recentRunHistory(
  adapters: ModelDiscoveryAdapters,
  startedAt: Date,
  host: DiscoveryRunHost
): Promise<RunHistory> {
  const since = new Date(startedAt.getTime() - RUN_LOOKBACK_MS);
  const runs = (await adapters.db.discoveryRuns.find({ startedAt: { $gte: since } })) as IModelDiscoveryRun[];
  const ordered = [...runs].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

  const lastOkAt = new Map<string, Date>();
  const validators = new Map<string, { etag?: string; contentHash?: string }>();
  const parserRows = new Map<string, Record<string, number>>();
  const recordCounts = new Map<string, number>();
  for (const run of ordered) {
    for (const report of run.sources ?? []) {
      if (!report.ok) continue;
      // Per parser, from the newest run that has a count: a run that leaves one out (a page went
      // unread) must not hide a row shift from the run after it.
      if (report.parserRows) {
        parserRows.set(report.name, { ...report.parserRows, ...parserRows.get(report.name) });
      }
      if (lastOkAt.has(report.name)) continue;
      lastOkAt.set(report.name, run.startedAt);
      if (report.etag || report.contentHash) {
        validators.set(report.name, { etag: report.etag, contentHash: report.contentHash });
      }
      if (typeof report.recordCount === 'number') recordCounts.set(report.name, report.recordCount);
    }
  }
  return { lastOkAt, validators, parserRows, recordCounts, priceFlags: priceFlagHistory(ordered, host) };
}

/**
 * 'ok' when nothing FAILED: every source attempted came back and the run was not
 * cut short. A skip is not a failure - a self-host install skips bedrock on
 * every run for want of an IAM role, and a source skipped as recently-fetched is
 * fresh data by definition - so a skip beside a successful attempt may not
 * degrade the run. Skips used to degrade it unconditionally, and the cost was
 * structural: lastSuccessfulRun is findOne({status:'ok'}), so a deployment that
 * always skips something never had one, the startup staleness gate never
 * tripped, and every container boot re-ran a full fan-out.
 *
 * Attempting nothing is the exception. Nothing failed, but nothing was
 * refreshed either, so the run may not claim the success that advances
 * lastSuccessfulRun - a deployment with no source configured would otherwise
 * report an unbroken string of successes while the catalog never moved. The
 * exception's own exception is 'recently-fetched', which is derived from a
 * successful fetch inside the interval: that data IS fresh, and degrading the
 * run that stood aside for it would degrade every stage sharing a cadence.
 *
 * It reports 'partial' and not a fourth status because 'partial' already
 * carries exactly this contract - commits what it verified, does not advance
 * lastSuccessfulRun - and every reader already handles it. Not 'failed',
 * because RunFailures has to keep meaning "the sources are broken" for the
 * consecutive-failure alarm; RunPartial is the counter that moves, and a
 * "Last success" that stops advancing on the admin card is the operator-facing
 * signal. The startup leg (packages/server-utils/src/modelDiscovery/startupLeg.ts)
 * then re-runs on every boot for a deployment configured with nothing: no
 * provider egress, but still a lease, a run document and a full read of the
 * rows and prices in force.
 */
function runStatus(
  attempted: number,
  succeeded: number,
  deadlineHit: boolean,
  skipped: ReadonlyArray<{ reason: SourceSkipReason }>
): 'ok' | 'partial' | 'failed' {
  if (attempted > 0 && succeeded === 0) return 'failed';
  const refreshedNothing = attempted === 0 && !skipped.some(skip => skip.reason === 'recently-fetched');
  if (refreshedNothing || succeeded < attempted || deadlineHit) return 'partial';
  return 'ok';
}

/** Keeps the summary line bounded when a wide source registry skips everything. */
const MAX_LOGGED_SKIP_NAMES_PER_REASON = 5;

/**
 * Skips for the summary line: "ok with nothing attempted" has to be readable,
 * and a bare count leaves the reader unable to say which source went missing.
 */
function describeSkips(skipped: ReadonlyArray<{ name: string; reason: SourceSkipReason }>): string {
  if (skipped.length === 0) return '0';
  const byReason = new Map<SourceSkipReason, string[]>();
  for (const { name, reason } of skipped) {
    const names = byReason.get(reason);
    if (names) names.push(name);
    else byReason.set(reason, [name]);
  }
  const groups = [...byReason].map(([reason, names]) => {
    const shown = names.slice(0, MAX_LOGGED_SKIP_NAMES_PER_REASON).join('+');
    const overflow = names.length - MAX_LOGGED_SKIP_NAMES_PER_REASON;
    return `${reason}:${overflow > 0 ? `${shown}+${overflow}more` : shown}`;
  });
  return `${skipped.length}(${groups.join(',')})`;
}

function computeJoinCoverage(
  contributions: ReadonlyArray<{ name: string; kind: string; records: Array<{ modelId: string }> }>,
  base: ReadonlyMap<string, ResolvedCatalogRecord>
): IDiscoveryJoinCoverage[] {
  return contributions
    .filter(contribution => contribution.kind === 'aggregator')
    .map(contribution => ({
      aggregator: contribution.name,
      matched: contribution.records.filter(record => base.has(record.modelId)).length,
      total: base.size,
    }));
}

/** Ids in force no aggregator matched: a work item, not a log line (sec 5.6). */
function unmatchedIds(
  contributions: ReadonlyArray<{ kind: string; records: Array<{ modelId: string }> }>,
  base: ReadonlyMap<string, ResolvedCatalogRecord>
): string[] {
  const aggregated = contributions.filter(contribution => contribution.kind === 'aggregator');
  if (aggregated.length === 0) return [];
  const matched = new Set(aggregated.flatMap(contribution => contribution.records.map(record => record.modelId)));
  return [...base.keys()].filter(modelId => !matched.has(modelId)).sort();
}

async function readMode(adapters: ModelDiscoveryAdapters): Promise<{
  enabled: boolean;
  mode: DiscoveryMode;
  autoEnable: DiscoveryAutoEnablePolicy;
  autoRemap: DiscoveryAutoRemapPolicy;
  allowEgress: boolean;
  probeNewModels: boolean;
  bandPct: number;
}> {
  const settings = adapters.db.adminSettings;
  const [enabled, mode, autoEnable, autoRemap, allowEgress, probeNewModels, bandPct] = await Promise.all([
    settings.getSettingsValue('enableModelDiscovery'),
    settings.getSettingsValue('modelDiscoveryMode'),
    settings.getSettingsValue('modelDiscoveryAutoEnable'),
    settings.getSettingsValue('modelDiscoveryAutoRemap'),
    settings.getSettingsValue('modelDiscoveryAllowEgress'),
    settings.getSettingsValue('modelDiscoveryProbeNewModels'),
    settings.getSettingsValue('modelDiscoveryPriceBandPct'),
  ]);
  return {
    enabled: enabled !== false,
    // Unrecognized values fail safe to the read-only mode.
    mode: mode === 'write' ? 'write' : 'report',
    autoEnable: autoEnable === 'manual' || autoEnable === 'all' ? autoEnable : 'priced',
    autoRemap: autoRemap === 'apply' ? 'apply' : 'suggest',
    allowEgress: allowEgress !== false,
    // On unless an operator turns it off: this replaces a human hand-writing
    // the profile, so off by default would leave every new OpenAI model
    // tool-less forever. The setting is the kill switch, not the opt-in.
    probeNewModels: probeNewModels !== false,
    // A band of 0 is legitimate ("flag every move"), so only an unusable value
    // falls back; NaN or a negative one would let every move through.
    bandPct: typeof bandPct === 'number' && Number.isFinite(bandPct) && bandPct >= 0 ? bandPct : DEFAULT_PRICE_BAND_PCT,
  };
}

function skippedResult(
  reason: 'disabled' | 'lease-held',
  mode: DiscoveryMode,
  autoEnable: DiscoveryAutoEnablePolicy
): ModelDiscoveryRunResult {
  return {
    outcome: 'skipped',
    skipReason: reason,
    mode,
    autoEnable,
    sources: [],
    skippedSources: [],
    diff: [],
    droppedRecords: [],
    absence: { sighted: [], missed: [], frozenBackends: [], frozenProfileIds: [] },
    prices: { rows: [], flags: [], overrides: [], longContextGaps: [] },
    lifecycle: { transitions: [], dateChanges: [], suggestions: [], wouldDeprecate: [] },
    metrics: emptyMetrics(),
    passes: 1,
  };
}

function emptyMetrics(): ModelDiscoveryMetrics {
  return {
    ModelsDiscovered: 0,
    ModelsPromoted: 0,
    ModelsBlockedByDispatch: 0,
    ModelsDeprecated: 0,
    PriceRowsAppended: 0,
    PriceFlagged: 0,
    NewPriceFlags: 0,
    CatalogRowsRejected: 0,
    DocsParserRowShift: 0,
    AggregatorJoinCoverage: {},
    SourceFailures: {},
    RunDuration: 0,
  };
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
