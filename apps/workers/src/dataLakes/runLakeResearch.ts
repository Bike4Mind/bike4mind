import {
  adminSettingsRepository,
  apiKeyRepository,
  creditTransactionRepository,
  dataLakeAccessGrantRepository,
  dataLakeProposalRepository,
  dataLakeRepository,
  dataLakeResearchConfigRepository,
  dataLakeResearchRunRepository,
  fabFileRepository,
  organizationRepository,
  spendFreezeRepository,
  usageEventRepository,
  userRepository,
} from '@bike4mind/database';
import {
  apiKeyService,
  dataLakeResearchService,
  dataLakeService,
  recordOperationalUsage,
  spendFreezeService,
} from '@bike4mind/services';
import { resolveWebSearchProviders, safeHostname, searchResearchPages } from '@bike4mind/services/llm';
import { getAvailableModels, type ApiKeyTable } from '@bike4mind/llm-adapters';
import { fetchAndParseURL, ssrfSafeDownload } from '@bike4mind/fab-pipeline';
import { getSettingsByNames } from '@bike4mind/utils';
import type { Logger } from '@bike4mind/observability';
import {
  isSpendFrozenError,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  RESEARCH_FEED_MAX_BYTES,
  researchFeedFingerprint,
  resolveScheduledWorkPayer,
} from '@bike4mind/common';
import type {
  IDataLakeResearchConfigDocument,
  IOrganizationDocument,
  ResearchFeedCursor,
  ResearchRunTotals,
  SettleResearchRunInput,
} from '@bike4mind/common';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { admitProposedSource } from '@bike4mind/server-utils/dataLakes/proposalAdmissionDeps';
import { serializeLakeClaim } from '@bike4mind/server-utils/dataLakes/serializeLakeClaim';

/**
 * Binds one queued research run (#1682) to the real world and executes it: the admin-configured
 * search provider, the deployment's model catalog, the ordinary URL fetcher, and the acquisition
 * queue's producer seam.
 *
 * The loop itself lives in `dataLakeResearchService.executeResearchRun` and is pure - everything
 * environment-shaped is here, which is also why this is the only file that has to change when a
 * scheduler (v2) becomes the thing that enqueues a run.
 */

const LOGGED_SEARCH_HOSTS = 10;
// A waiting page releases after a delay that runs from the search, so unresolved links are retried later in the run.
const GOTO_RETRY_ROUNDS = 3;
const GOTO_RETRY_WAIT_MS = 60_000;
const GOTO_RETRY_SPACING_MS = 2_000;
const GOTO_RETRY_MAX_LINKS = 15;
const GOTO_RETRY_MIN_REMAINING_MS = 300_000;
const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const FEED_DOWNLOAD_TIMEOUT_MS = 10_000;
const FEED_MAX_MEGABYTES = RESEARCH_FEED_MAX_BYTES / (1024 * 1024);

/** What the loop reports back, so the handler can log a one-line outcome. */
export interface ResearchRunOutcome {
  /** False when the run row was not claimable - an SQS redelivery of work already done. */
  claimed: boolean;
}

/**
 * The one place the extraction contract is honored. `proposeDataLakeContent` requires the
 * candidate's text to be what the INGESTION door would extract from the same URL, and for a URL the
 * ingestion door is `createFabFileByUrl`: it writes `fetchAndParseURL`'s `textContent` to storage
 * with that `mimeType`, and the chunker's `text/*` branch then sets `getExtractedText()` to exactly
 * those bytes. So passing `textContent` through verbatim - not a re-render, not a summary - is what
 * makes the two hashes comparable.
 *
 * The PDF arm is the documented exception. There `textContent` is the raw PDF buffer, and the
 * chunker extracts from it with a PDF parser, so hashing what we hold would fingerprint bytes the
 * door will never produce - a hash guaranteed to differ from the member it is compared against.
 * Sending no text is the honest answer: source-keyed dedup (the queue's PRIMARY key) is unaffected,
 * and the cost is that a declined PDF's tombstone can never be cleared by the page changing.
 */
async function fetchSourceForProposal(url: string, logger: Logger) {
  try {
    const { title, textContent, mimeType, finalUrl, chromeOnly } = await fetchAndParseURL(url, { logger });
    // Only navigation survived pruning: the judge scored the search snippet, not this text, so a
    // proposal built from it would carry site chrome as its excerpt. Counted as `fetchFailed`.
    if (chromeOnly) {
      logger.info('[lakeResearch] fetched page held only site chrome', { url });
      return { unreadable: true as const };
    }
    const isExtractableText = typeof textContent === 'string' && mimeType.startsWith('text/');
    return { title, finalUrl, text: isExtractableText ? textContent : undefined };
  } catch (error) {
    // Fail-soft per candidate: a dead link, a 403 or an SSRF refusal costs this one source, never
    // the run. The loop counts it as `fetchFailed` so the total is visible on the run card.
    logger.info('[lakeResearch] could not fetch candidate source', { url, error });
    return null;
  }
}

const isOverCapError = (error: unknown): boolean =>
  error instanceof Error && /maxContentLength|maxBodyLength/.test(error.message);

/**
 * Download and parse a feed. Every failure becomes a `FeedUnavailableError` whose message is what a
 * lake manager reads on the run card. The raw cause goes to the log, since it can name internal hosts.
 */
export async function readFeedFromUrl(url: string, logger: Logger) {
  let downloaded: Awaited<ReturnType<typeof ssrfSafeDownload>>;
  try {
    downloaded = await ssrfSafeDownload(url, {
      maxBytes: RESEARCH_FEED_MAX_BYTES,
      timeoutMs: FEED_DOWNLOAD_TIMEOUT_MS,
    });
  } catch (error) {
    logger.info('[lakeResearch] could not download feed', { error: error instanceof Error ? error.message : error });
    throw new dataLakeResearchService.FeedUnavailableError(
      isOverCapError(error)
        ? `This feed is larger than ${FEED_MAX_MEGABYTES} MB`
        : 'The feed could not be downloaded. Check the address and that the site is reachable.'
    );
  }
  let items: ReturnType<typeof dataLakeResearchService.parseFeed>;
  try {
    items = dataLakeResearchService.parseFeed(
      decodeFeedBody(downloaded.data, downloaded.contentType),
      downloaded.finalUrl
    );
  } catch (error) {
    logger.info('[lakeResearch] could not parse feed', { error: error instanceof Error ? error.message : error });
    items = null;
  }
  if (!items) throw new dataLakeResearchService.FeedUnavailableError('This address is not an RSS or Atom feed');
  return items;
}

/** Charset from the Content-Type header, else the XML declaration, else UTF-8. An unknown label falls back to UTF-8. */
export function decodeFeedBody(data: Buffer, contentType?: string | null): string {
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? '')?.[1];
  // The declaration is ASCII-compatible in every charset a feed uses, so latin1 reads it safely.
  const fromDeclaration = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([\w.:-]+)["']/i.exec(
    data.subarray(0, 256).toString('latin1')
  )?.[1];
  for (const label of [fromHeader, fromDeclaration]) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(data);
    } catch {
      // Unknown label: try the next source.
    }
  }
  return new TextDecoder('utf-8').decode(data);
}

/** Provider errors can carry a whole request echo; the run card needs the gist, not the payload. */
const JUDGE_ERROR_MAX_CHARS = 300;

/**
 * The run card's account of a judge that failed on `failedCount` candidates. Names the model and
 * the first error, because "the model failed" is only actionable when it says which model and how.
 */
export function describeJudgeFailure(
  model: string,
  failedCount: number,
  judgeError: string | undefined,
  allFailed: boolean
): string {
  const scope = allFailed
    ? `every candidate it tried (${failedCount}), so nothing was proposed`
    : `${failedCount} candidate${failedCount === 1 ? '' : 's'}`;
  const cause = judgeError ? `: ${judgeError.slice(0, JUDGE_ERROR_MAX_CHARS)}` : '';
  return `The relevance judge (${model}) failed on ${scope}${cause}`;
}

/**
 * Execute one queued run end to end. Idempotent at the claim: a redelivery of a run that already
 * ran finds it non-`queued` and returns `claimed: false` without spending anything.
 */
export async function runLakeResearch(
  runId: string,
  logger: Logger,
  options: { remainingTimeMs?: () => number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<ResearchRunOutcome> {
  const claimed = await dataLakeResearchRunRepository.claimForExecution(runId, new Date());
  if (!claimed) return { claimed: false };

  // Set once the judge model resolves, and stamped on every settle from then on - including a
  // fault's. Also read by `recordSpend` below, so the eventual usage event names the real
  // model/provider rather than a guess - undefined here means no judgment ever ran.
  let judgeModel: string | undefined;

  const settle = (input: Omit<SettleResearchRunInput, 'judgeModel'>) =>
    dataLakeResearchRunRepository.settleRun(runId, { ...input, judgeModel });

  /**
   * The claim is a one-way door, so EVERY path from here on has to settle: a run left `running`
   * could never be re-claimed by a redelivery and would hold the one-at-a-time guard shut against
   * every later run on this lake. `failAndRethrow` is that guarantee for the faults, and each
   * settle-and-return below is it for the terminal operator facts.
   */
  const failAndRethrow = async (error: unknown, spent: number, totals: ResearchRunTotals): Promise<never> => {
    await settle({
      status: 'failed',
      completedAt: new Date(),
      spentMicroUsd: spent,
      totals,
      error: error instanceof Error ? error.message : 'The research run failed unexpectedly',
    });
    throw error;
  };

  // Deliberately NOT `.catch(() => null)`: a read fault is not an answer of "deleted". Swallowing it
  // would settle the run with a message naming a cause that did not happen, and record a database
  // outage as a benign user-facing outcome. The fault settles with its REAL message and rethrows, so
  // the queue's alarms see it.
  const lake = await dataLakeRepository
    .findById(claimed.dataLakeId)
    .catch(error => failAndRethrow(error, 0, claimed.totals));
  if (!lake) {
    // The lake genuinely went away between enqueue and execution. Terminal, not retryable. No
    // History event either - there is no lake left to audit into.
    await settle({
      status: 'failed',
      completedAt: new Date(),
      spentMicroUsd: 0,
      totals: claimed.totals,
      error: 'The data lake this run targets no longer exists',
    });
    return { claimed: true };
  }

  // A platform lake is paid by the platform, so no person's account is read: the monthly budget is
  // re-checked instead, without this run's own row (the pre-flight already counted it as its ceiling).
  const platform = dataLakeService.isPlatformLake(lake);
  if (platform) {
    try {
      await dataLakeResearchService.assertPlatformResearchBudget(
        lake,
        claimed.levers.costCeilingMicroUsd,
        { db: { dataLakeResearchRuns: dataLakeResearchRunRepository, adminSettings: adminSettingsRepository } },
        runId
      );
    } catch (error) {
      if (!dataLakeResearchService.isPlatformBudgetExhaustedError(error))
        return failAndRethrow(error, 0, claimed.totals);
      await settle({
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: claimed.totals,
        error: error instanceof Error ? error.message : 'The monthly research budget is used up',
      });
      return { claimed: true };
    }
  }

  // Re-checked here because a queued or scheduled run outlives the start that admitted it: an owner
  // blocked since then (ban, dispute, suspension) must not have research spent on their behalf.
  const owner = platform
    ? null
    : await userRepository.findById(lake.createdByUserId).catch(error => failAndRethrow(error, 0, claimed.totals));
  if (owner && aiAccessDeniedMessage(owner)) {
    await settle({
      status: 'failed',
      completedAt: new Date(),
      spentMicroUsd: 0,
      totals: claimed.totals,
      error: "This data lake's owner account cannot run research",
    });
    return { claimed: true };
  }

  // A pause since the start was admitted stops the run before it spends. The subject is the holder
  // `recordSpend` charges: the payer stored on the run (the owner's saved payer for a run without one).
  // A failed read settles failed and rethrows, like the reads above.
  let billedOrganization: IOrganizationDocument | null = null;
  if (owner) {
    const memberOrgIds = await organizationRepository
      .findMembershipOrgIds(owner.id)
      .catch(error => failAndRethrow(error, 0, claimed.totals));
    const payer = resolveScheduledWorkPayer({ payerOrganizationId: claimed.payerOrganizationId }, owner, memberOrgIds);
    if (payer.status === 'pays' && payer.organizationId) {
      billedOrganization = await organizationRepository
        .findById(payer.organizationId)
        .catch(error => failAndRethrow(error, 0, claimed.totals));
    }
    // The owner left the paying organization, or it is gone: never fall back to the owner's own credits.
    if (payer.status === 'owner_left' || (payer.organizationId && !billedOrganization)) {
      await settle({
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: claimed.totals,
        error: "This data lake's owner account cannot run research on the organization it was set up with",
      });
      return { claimed: true };
    }
    try {
      await spendFreezeService.assertSpendNotFrozen(
        spendFreezeSubjectForRequest({ user: owner }, billedOrganization?.id ?? null),
        { db: { spendFreezes: spendFreezeRepository } }
      );
    } catch (error) {
      if (!isSpendFrozenError(error)) return failAndRethrow(error, 0, claimed.totals);
      await settle({
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: claimed.totals,
        error: error.message,
      });
      return { claimed: true };
    }
  }

  // Mirrors what the loop last reported, so the `failed` settle below records the money actually
  // spent rather than zero. A run that dies after four judgments really did spend four judgments,
  // and reporting 0 would make the per-lake ceiling look untouched on the very run that proves it
  // is needed.
  let spentMicroUsd = 0;
  let totals: ResearchRunTotals = claimed.totals;
  let judgeProvider: string | undefined;
  const judgeUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };

  // A run reaching an outcome left no trace in the lake's History tab. `.catch()` here is
  // deliberate belt-and-suspenders: `recordLakeConfigChange` itself is already best-effort and
  // never throws, but `recordRunEffects` below awaits this alongside `recordSpend` via
  // `Promise.all`, so ANY future addition to this call that could reject (a query, a lookup) would
  // otherwise be able to re-settle an already-completed run as failed, or leave a failed run stuck
  // `running` forever - exactly the bug a missing guard here caused once already.
  const recordOutcome = (outcome: 'completed' | 'failed') =>
    dataLakeResearchService
      .recordResearchRunOutcome(lake, claimed.levers.query, outcome, runId, {
        db: { ...lakeConfigAuditDb },
        logger,
      })
      .catch(err => logger.warn(`[lakeResearch] outcome record failed: ${err}`));

  // The judge's own cost never reached a UsageEvent, so it never showed up on the Spend
  // tab even though the runs API reported it. Recorded ONCE per run (not per judged candidate) -
  // one ledger row per run is what the "By feature" breakdown on the Spend tab groups against,
  // matching how the runs list itself reports a single total rather than a row per judgment.
  //
  // Takes the amount EXPLICITLY rather than reading the outer `spentMicroUsd` closure variable:
  // on success, that variable happens to equal `result.spentMicroUsd` in the real executor (every
  // judgment branch ticks `onProgress` before returning), but a caller with no `onProgress` port
  // (a test double, or a future one) would otherwise read a stale 0. On the failure path the
  // closure value is the best available regardless, and can itself undercount by one judgment if
  // `propose` throws after that judgment was priced but before its progress tick.
  const recordSpend = async (amountMicroUsd: number) => {
    if (amountMicroUsd <= 0 && Object.values(judgeUsage).every(tokens => tokens === 0)) return;
    if (!judgeModel) {
      // Should not happen once any judgment has run (judgeModel is set before the first `judge`
      // port call), but this guards against a future path that could report spend without one.
      logger.warn('[lakeResearch] research spend not recorded: no judge model was resolved', {
        runId,
        dataLakeId: lake.id,
        amountMicroUsd,
      });
      return;
    }
    if (platform) {
      // Record-only under the platform principal: nothing is debited and no creator is looked up.
      await recordOperationalUsage(
        {
          requestId: runId,
          user: { id: PLATFORM_LAKES_SYSTEM_USER_ID },
          organization: null,
          dataLakeId: lake.id,
          feature: 'operations',
          provider: judgeProvider ?? 'unknown',
          model: judgeModel,
          ...judgeUsage,
          costUsd: amountMicroUsd / 1_000_000,
          source: 'system',
          bypassCreditBilling: true,
        },
        { db: { usageEvents: usageEventRepository, adminSettings: adminSettingsRepository }, logger }
      ).catch(err => logger.warn(`[lakeResearch] spend record failed: ${err}`));
      return;
    }
    // `recordOperationalUsage` needs a real, billable IUserDocument (its credit-deduction path
    // shares the same required type) - there is no safe synthetic stand-in for a creator whose
    // account was deleted. Logged so the drop is traceable instead of the money silently vanishing
    // from the Spend tab a second time. The run's ceiling check in startResearchRun refuses this
    // same case up front, so reaching here means the owner went away between start and execution.
    const user = await userRepository.findById(lake.createdByUserId).catch(() => null);
    if (!user) {
      logger.warn('[lakeResearch] research spend not recorded: the lake creator could not be resolved', {
        runId,
        dataLakeId: lake.id,
        createdByUserId: lake.createdByUserId,
        amountMicroUsd,
      });
      return;
    }
    // Read again for the current balance, but settled on the account admitted above even if that read fails.
    const organization = billedOrganization
      ? ((await organizationRepository.findById(billedOrganization.id).catch(() => null)) ?? billedOrganization)
      : null;
    await recordOperationalUsage(
      {
        requestId: runId,
        user,
        organization,
        dataLakeId: lake.id,
        feature: 'operations',
        provider: judgeProvider ?? 'unknown',
        model: judgeModel,
        ...judgeUsage,
        // The ACTUAL spend, not the ceiling: the ceiling is what the balance pre-flight had to
        // cover, and it is the in-run guard that stops the loop - charging the ceiling here would
        // bill for judgments that never ran.
        costUsd: amountMicroUsd / 1_000_000,
        source: 'system',
        // Charged to the lake owner (org pool when they belong to one) on every deployment that
        // meters credits, regardless of `billOperationalUsage`. The per-run ceiling bounds one run
        // and the owner's balance now bounds the total, so this is no longer the double-charge the
        // old bypass avoided - it is the charge that bound relies on. `forceCreditBilling` is what
        // makes the settlement agree with the pre-flight in startResearchRun, which refuses to start
        // a run the owner cannot cover.
        forceCreditBilling: true,
        // The key or grant that started the run gets the settled credits on its meter; the owner still pays.
        apiKeyId: claimed.apiKeyId ?? undefined,
      },
      {
        db: {
          usageEvents: usageEventRepository,
          adminSettings: adminSettingsRepository,
          creditTransactions: creditTransactionRepository,
          users: userRepository,
          organizations: organizationRepository,
          keySpend: keySpendMeterDb,
        },
        logger,
      }
    ).catch(err => logger.warn(`[lakeResearch] spend record failed: ${err}`));
  };

  const recordRunEffects = (outcome: 'completed' | 'failed', amountMicroUsd: number) =>
    Promise.all([recordOutcome(outcome), recordSpend(amountMicroUsd)]);

  // Best-effort: the run is already settled, and a lost cursor only means some items are judged again.
  // Skipped when the config's settings changed mid-run, since the cursor no longer matches them. Two
  // overlapping runs under the same settings are last-writer-wins.
  const writeFeedCursor = async (configId: string, lakeId: string, feedUrl: string, cursor: ResearchFeedCursor) => {
    try {
      const current = await dataLakeResearchConfigRepository.findByIdInLake(configId, lakeId);
      if (
        !current ||
        researchFeedFingerprint(dataLakeResearchService.feedFingerprintLevers(current)) !== cursor.fingerprint
      ) {
        logger.info('[lakeResearch] feed cursor not written: the config changed during the run', { runId });
        return;
      }
      await dataLakeResearchConfigRepository.recordFeedCursor(configId, feedUrl, cursor);
    } catch (error) {
      logger.warn('[lakeResearch] feed cursor write failed; run unaffected', { runId, error });
    }
  };

  const keyAdapters = { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames };

  // True once `executeResearchRun` itself has resolved - distinguishes "the run failed" from "the
  // run succeeded but recording its outcome failed", so the catch below never mistakes the latter
  // for the former (see the catch block for why that distinction matters).
  let executionSucceeded = false;

  try {
    const isFeedRun = claimed.levers.source === 'feed';
    // A feed run reads no search provider, so a deployment without one still runs feeds.
    const [provider, backup] = isFeedRun ? [null, null] : await resolveWebSearchProviders(keyAdapters);
    if (!isFeedRun && !provider) {
      // Not thrown: an unconfigured deployment is an operator fact, not a transient fault, and
      // throwing would burn three SQS deliveries and a DLQ entry on a message that can never
      // succeed. The message a lake manager reads names what an admin has to do.
      await settle({
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: claimed.totals,
        error:
          'Web search is not configured. An administrator needs to set a Serper API key or a SearXNG URL in Admin > API Keys.',
      });
      await recordRunEffects('failed', 0);
      return { claimed: true };
    }

    // The provider's end-user id: the principal on a platform lake, where no person is behind the spend.
    const endUserId = platform ? PLATFORM_LAKES_SYSTEM_USER_ID : lake.createdByUserId;
    const apiKeyTable = (await apiKeyService.getEffectiveLLMApiKeys(
      // The lake's OWNER, not the user who pressed Run: the run spends against the lake, and a
      // scheduled v2 run has no human behind it at all. A platform lake has no owner keys: platform keys only.
      platform ? null : lake.createdByUserId,
      keyAdapters,
      { logger }
    )) as ApiKeyTable;
    const models = await getAvailableModels(apiKeyTable);
    const judgeService = new dataLakeResearchService.RelevanceJudgeService(logger);
    const itemRuleService = new dataLakeResearchService.ItemRuleService(logger);
    // Resolved once, against the live catalog: a config naming a model this deployment has since
    // retired or disabled falls back rather than failing the whole run. Disabled counts because the
    // picker drops disabled models, but a config saved before the model was disabled still names it.
    // The fallback is the admin's ResearchJudgeDefaultModel, then the code default.
    const offered = (id: string | null | undefined): id is string =>
      !!id && models.some(m => m.id === id && !m.disabled);
    const judgeSettings = await getSettingsByNames(
      ['ResearchJudgeDefaultModel'],
      { adminSettings: adminSettingsRepository },
      { logger }
    );
    const adminDefaultModel = judgeSettings?.ResearchJudgeDefaultModel;
    const configuredModel = claimed.levers.model;
    const model = offered(configuredModel)
      ? configuredModel
      : offered(adminDefaultModel)
        ? adminDefaultModel
        : dataLakeResearchService.RELEVANCE_JUDGE_DEFAULT_MODEL;
    judgeModel = model;
    if (configuredModel && model !== configuredModel) {
      logger.warn('[lakeResearch] configured judge model is unavailable; falling back', {
        runId,
        configuredModel,
        model,
      });
    }
    judgeProvider = models.find(m => m.id === model)?.backend;

    // The trust rule is whoever last saved the config, so auto-admit acts only while that person can
    // still manage the lake; otherwise results wait for review. Any save moves trust, including a
    // schedule pause or resume that sends no site lists.
    // The author's record and admin orgs are resolved once per run; grants stay live per admit.
    const authorActors = new Map<string, Promise<dataLakeService.ManageActor | null>>();
    const resolveAuthorActor = (authorId: string): Promise<dataLakeService.ManageActor | null> => {
      let actor = authorActors.get(authorId);
      if (!actor) {
        actor = (async () => {
          const author = await userRepository.findById(authorId);
          if (!author || aiAccessDeniedMessage(author)) return null;
          const administeredOrgIds = await organizationRepository.findIdsWithAdminRights(author.id);
          return { userId: author.id, isAdmin: author.isAdmin === true, administeredOrgIds };
        })().catch(error => {
          // A transient lookup failure must not leave the rest of the run pending.
          authorActors.delete(authorId);
          throw error;
        });
        authorActors.set(authorId, actor);
      }
      return actor;
    };
    const configAuthorCanManage = async (
      config: Pick<IDataLakeResearchConfigDocument, 'createdByUserId' | 'lastUpdatedByUserId'>,
      grants: readonly dataLakeService.LakeGrant[],
      owner: { user: { id: string; isAdmin?: boolean }; administeredOrgIds: string[] }
    ): Promise<boolean> => {
      // A platform admin's save makes that admin the author, so auto-admit then runs on the admin's trust.
      const authorId = config.lastUpdatedByUserId || config.createdByUserId;
      if (!authorId) return false;
      const author =
        authorId === owner.user.id
          ? {
              userId: owner.user.id,
              isAdmin: owner.user.isAdmin === true,
              administeredOrgIds: owner.administeredOrgIds,
            }
          : await resolveAuthorActor(authorId);
      return author !== null && dataLakeService.canManageLake(lake, author, grants);
    };

    // Re-resolved on every admit: ownership can transfer mid-run, and the rule must act as whoever
    // owns the lake now. The live config's off switch and site lists can only narrow admits mid-run;
    // enabling it, adding sites or adding item rules applies from the next run. Never throws: a failure leaves it pending.
    const autoAdmit: dataLakeResearchService.ResearchRunPorts['autoAdmit'] = async (proposal, rule) => {
      try {
        const grants = await dataLakeService.loadActiveLakeGrants(lake, {
          db: { dataLakeAccessGrants: dataLakeAccessGrantRepository },
        });
        const [ownerUserId] = dataLakeService.resolveEffectiveOwnerIds(lake, grants);
        const ownerUser = ownerUserId ? await userRepository.findById(ownerUserId) : null;
        if (!ownerUser) {
          const why = ownerUserId ? 'the lake owner did not resolve to a user' : 'the lake has no effective owner';
          logger.warn(`[lakeResearch] auto-admit left the proposal pending: ${why}`, {
            dataLakeId: lake.id,
            ownerUserId,
          });
          return 'left_pending';
        }
        if (aiAccessDeniedMessage(ownerUser)) return 'left_pending';
        const administeredOrgIds = await organizationRepository.findIdsWithAdminRights(ownerUser.id);
        const config = await dataLakeResearchConfigRepository.findByIdInLake(claimed.configId, lake.id);
        const stopReason = !config
          ? 'config_missing'
          : config.autoAdmitTrusted !== true
            ? 'auto_admit_off'
            : !(await configAuthorCanManage(config, grants, { user: ownerUser, administeredOrgIds }))
              ? 'author_cannot_manage'
              : null;
        if (!config || stopReason) {
          logger.info('[lakeResearch] auto-admit stopped by the live config', {
            runId,
            proposalId: proposal.id,
            reason: stopReason,
          });
          return 'left_pending';
        }
        const liveRules = dataLakeResearchService.normalizeResearchLevers(config);
        if (dataLakeResearchService.matchSource(proposal.sourceUrl, liveRules).verdict !== 'trusted') {
          logger.info('[lakeResearch] auto-admit stopped by the live config', {
            runId,
            proposalId: proposal.id,
            reason: 'source_not_trusted_live',
          });
          return 'left_pending';
        }
        const result = await dataLakeService.autoApproveDataLakeProposal(
          proposal.id,
          {
            configId: claimed.configId,
            configName: config.name ?? claimed.levers.query,
            owner: { userId: ownerUser.id, isAdmin: false, administeredOrgIds },
            isTrusted: url => {
              const entry = rule.isTrusted(url);
              return entry !== null && dataLakeResearchService.trustedEntryForUrl(url, liveRules) !== null
                ? entry
                : null;
            },
          },
          {
            db: {
              dataLakeProposals: dataLakeProposalRepository,
              dataLakes: dataLakeRepository,
              dataLakeAccessGrants: dataLakeAccessGrantRepository,
              ...lakeConfigAuditDb,
            },
            admitSource: admitProposedSource,
            serializeClaim: serializeLakeClaim,
            logger,
          }
        );
        if (result.outcome === 'left_pending') {
          logger.info('[lakeResearch] auto-admit left the proposal pending', {
            runId,
            proposalId: proposal.id,
            reason: result.reason,
          });
        }
        return result.outcome === 'admitted' ? 'admitted' : 'left_pending';
      } catch (error) {
        logger.warn('[lakeResearch] auto-admit failed; proposal left pending', {
          runId,
          proposalId: proposal.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return 'left_pending';
      }
    };

    const ports: dataLakeResearchService.ResearchRunPorts = {
      ...(claimed.levers.autoAdmitTrusted === true ? { autoAdmit } : {}),
      ...(isFeedRun ? { readFeed: (url: string) => readFeedFromUrl(url, logger) } : {}),
      search: async (query, maxResults, recencyDays) => {
        if (!provider) throw new Error('Web search is not available for this run');
        let outcome: Awaited<ReturnType<typeof searchResearchPages>>;
        try {
          outcome = await searchResearchPages(provider, backup, query, maxResults, { recencyDays });
        } catch (error) {
          logger.error('[lakeResearch] search failed', {
            runId,
            query,
            maxResults,
            recencyDays,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        const { results: rawHits, servedBy, calls: searchCalls } = outcome;
        // Classification reads the stored URL, so a provider redirect must be resolved here.
        // Sequential: concurrent requests to the redirect host may be refused. The log records why each one fails.
        const sleep = options.sleep ?? defaultSleep;
        const entries: Array<{
          hit: (typeof rawHits)[number];
          position: number;
          url: string;
          resolved: dataLakeResearchService.SearchRedirectResult['resolved'];
          via?: dataLakeResearchService.SearchRedirectVia;
          detail?: dataLakeResearchService.UnresolvedDetail;
          cookies?: string[];
        }> = [];
        for (const [index, hit] of rawHits.entries()) {
          const { url, resolved, detail, via, retryCookies } = await dataLakeResearchService.resolveSearchRedirect(
            hit.url
          );
          entries.push({ hit, position: index + 1, url, resolved, via, detail, cookies: retryCookies });
        }

        // A link whose display host the source lists would drop gets no wait: the run drops it either way.
        const isRetryable = (entry: (typeof entries)[number]) =>
          entry.resolved === 'unresolved' &&
          dataLakeResearchService.isRetryableUnresolved(entry.detail) &&
          dataLakeResearchService.displayHostDropVerdict(entry.hit.displayHost, claimed.levers) === null;
        const eligible = entries.filter(isRetryable).length;
        const retryTargets = entries.filter(isRetryable).slice(0, GOTO_RETRY_MAX_LINKS);
        const timeLeft = () => options.remainingTimeMs?.() ?? Number.POSITIVE_INFINITY;
        let rounds = 0;
        let waitedMs = 0;
        let resolvedOnRetry = 0;
        let skippedForTime = false;
        while (rounds < GOTO_RETRY_ROUNDS) {
          const due = retryTargets.filter(isRetryable);
          if (due.length === 0) break;
          if (timeLeft() < GOTO_RETRY_MIN_REMAINING_MS + GOTO_RETRY_WAIT_MS) {
            skippedForTime = true;
            break;
          }
          await sleep(GOTO_RETRY_WAIT_MS);
          waitedMs += GOTO_RETRY_WAIT_MS;
          rounds += 1;
          for (const [index, entry] of due.entries()) {
            if (timeLeft() < GOTO_RETRY_MIN_REMAINING_MS) {
              skippedForTime = true;
              break;
            }
            if (index > 0) await sleep(GOTO_RETRY_SPACING_MS);
            const result = await dataLakeResearchService.resolveSearchRedirect(entry.hit.url, {
              cookies: entry.cookies,
            });
            entry.url = result.url;
            entry.resolved = result.resolved;
            entry.via = result.via;
            entry.detail = result.detail;
            if (result.retryCookies) entry.cookies = result.retryCookies;
            if (result.resolved === 'followed') resolvedOnRetry += 1;
          }
          if (skippedForTime) break;
        }

        const resolution = { decoded: 0, followed: 0, unresolved: 0 };
        const followedVia: Record<string, number> = {};
        const unresolvedDetails: Array<
          (dataLakeResearchService.UnresolvedDetail | { reason: 'unknown' }) & { position: number }
        > = [];
        const seenUrls = new Set<string>();
        const hits: Array<(typeof rawHits)[number] & { unresolvedRedirect?: true }> = [];
        for (const entry of entries) {
          if (entry.resolved !== 'not_redirect') resolution[entry.resolved] += 1;
          if (entry.resolved === 'followed' && entry.via) followedVia[entry.via] = (followedVia[entry.via] ?? 0) + 1;
          if (entry.resolved === 'unresolved') {
            unresolvedDetails.push({ ...(entry.detail ?? { reason: 'unknown' }), position: entry.position });
          }
          if (seenUrls.has(entry.url)) continue;
          seenUrls.add(entry.url);
          hits.push({
            ...entry.hit,
            url: entry.url,
            ...(entry.resolved === 'unresolved' ? { unresolvedRedirect: true } : {}),
          });
        }
        // Hostnames too: a run that proposes nothing stores no provenance, so off-topic hits are
        // otherwise invisible after the fact.
        logger.log('[lakeResearch] search', {
          runId,
          provider: servedBy.name,
          searchCalls,
          query,
          maxResults,
          recencyDays,
          hits: hits.length,
          redirects: resolution,
          followedVia,
          unresolvedDetails,
          ...(rounds > 0 || skippedForTime
            ? {
                retry: {
                  eligible,
                  rounds,
                  waitedMs,
                  resolvedOnRetry,
                  stillUnresolved: eligible - resolvedOnRetry,
                  skippedForTime,
                },
              }
            : {}),
          hosts: hits.slice(0, LOGGED_SEARCH_HOSTS).map(hit => safeHostname(hit.url)),
        });
        return hits.map(hit => ({
          title: hit.title,
          url: hit.url,
          snippet: hit.snippet,
          ...(hit.unresolvedRedirect ? { unresolvedRedirect: true } : {}),
          ...(hit.unresolvedRedirect && hit.displayHost ? { displayHost: hit.displayHost } : {}),
        }));
      },
      judge: async candidate => {
        const judgment = await judgeService.judge({
          apiKeyTable,
          models,
          model,
          question: claimed.levers.query,
          title: candidate.title,
          url: candidate.url,
          snippet: candidate.snippet,
          endUserId,
        });
        judgeUsage.inputTokens += judgment.inputTokens ?? 0;
        judgeUsage.outputTokens += judgment.outputTokens ?? 0;
        judgeUsage.cachedInputTokens += judgment.cacheReadInputTokens ?? 0;
        judgeUsage.cacheWriteTokens += judgment.cacheCreationInputTokens ?? 0;
        return judgment;
      },
      ...((claimed.levers.itemRules?.length ?? 0) > 0
        ? {
            evaluateItemRules: async (rules, item) => {
              const result = await itemRuleService.evaluate({
                apiKeyTable,
                models,
                model,
                rules,
                item,
                endUserId,
              });
              judgeUsage.inputTokens += result.inputTokens;
              judgeUsage.outputTokens += result.outputTokens;
              judgeUsage.cachedInputTokens += result.cacheReadInputTokens;
              judgeUsage.cacheWriteTokens += result.cacheCreationInputTokens;
              return result;
            },
          }
        : {}),
      fetchSource: url => fetchSourceForProposal(url, logger),
      propose: candidate =>
        dataLakeService.proposeDataLakeContent(lake, candidate, {
          db: { dataLakeProposals: dataLakeProposalRepository, fabFiles: fabFileRepository },
        }),
      // Best-effort: a failed progress write must not end a run that is otherwise working - the
      // settle at the end writes the authoritative totals either way. Logged rather than dropped, so
      // "the card never moved" can be told apart from "the card never got written".
      onProgress: (spent, running) => {
        spentMicroUsd = spent;
        totals = running;
        return dataLakeResearchRunRepository
          .recordProgress(runId, spent, running, model)
          .catch(error => logger.warn('[lakeResearch] progress write failed; run continues', { runId, error }));
      },
      now: () => new Date(),
      remainingTimeMs: options.remainingTimeMs,
    };

    const storedFeedCursor = isFeedRun
      ? ((await dataLakeResearchConfigRepository.findByIdInLake(claimed.configId, lake.id))?.feedCursor ?? null)
      : null;

    let result: Awaited<ReturnType<typeof dataLakeResearchService.executeResearchRun>>;
    try {
      result = await dataLakeResearchService.executeResearchRun(
        claimed.levers,
        runId,
        ports,
        storedFeedCursor,
        claimed.configId
      );
    } catch (error) {
      if (!(error instanceof dataLakeResearchService.FeedUnavailableError)) throw error;
      // Settled, not rethrown: an SQS retry would hit the same dead feed. The schedule tries again next cadence.
      await settle({
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd,
        totals,
        error: error.message,
      });
      await recordRunEffects('failed', spentMicroUsd);
      return { claimed: true };
    }
    executionSucceeded = true;

    const judgeFailure =
      result.totals.judgeFailed > 0
        ? describeJudgeFailure(model, result.totals.judgeFailed, result.judgeError, result.judgeStepFailed)
        : undefined;

    // A judge that failed on everything is a failed run, not an empty web - see `judgeStepFailed`.
    // Settled rather than thrown: a model that cannot judge fails the same way on every redelivery.
    const outcome: 'completed' | 'failed' = result.judgeStepFailed ? 'failed' : 'completed';
    await settle({
      status: outcome,
      completedAt: new Date(),
      stopReason: result.stopReason,
      spentMicroUsd: result.spentMicroUsd,
      totals: result.totals,
      feedBacklog: result.feedBacklog,
      error: judgeFailure,
    });
    // On a failed judge step the executor returns a retries-only cursor; every other failure returns none.
    if (result.feedCursor && claimed.levers.feedUrl) {
      await writeFeedCursor(claimed.configId, lake.id, claimed.levers.feedUrl, result.feedCursor);
    }
    await recordRunEffects(outcome, result.spentMicroUsd);
    logger.log('[lakeResearch] run finished', {
      runId,
      judgeModel: model,
      stopReason: result.stopReason,
      judgeStepFailed: result.judgeStepFailed,
      ...result.totals,
    });
    return { claimed: true };
  } catch (error) {
    if (executionSucceeded) {
      // The run itself succeeded and spent money - what threw was the terminal settle write (e.g. a
      // step-down/connection reset on the updateOne), not the run. We cannot tell whether that write
      // actually landed server-side before the ack was lost, so re-settling or re-recording here
      // would either silently overwrite a real outcome row or permanently misreport a run that
      // worked. Rethrown as-is instead, deliberately at the cost of leaving the row stuck `running`:
      // `claimForExecution` only reclaims `queued` rows, so nothing automatically repairs this any
      // more than it would a wrong `failed` - there is no reaper (see `countActiveByLake`'s own
      // "no cancel endpoint, no reaper cron" note; the age bound there only excludes a stale row
      // from the active-run count, it does not flip its status). But a row stuck `running` is a
      // detectable, honest "we don't know" - this `logger.error` and the run's own age are what an
      // operator would query for - where a silently-wrong `failed` is neither detectable nor undoable.
      logger.error('[lakeResearch] run completed but recording its outcome failed; leaving the run unresolved', {
        runId,
        error,
      });
      throw error;
    }
    // The spend and totals the loop last reported, not zero - see `spentMicroUsd` above.
    await recordRunEffects('failed', spentMicroUsd);
    return failAndRethrow(error, spentMicroUsd, totals);
  }
}
