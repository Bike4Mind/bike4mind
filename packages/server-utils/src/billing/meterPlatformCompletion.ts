import { randomUUID } from 'crypto';
import {
  geminiThinkingOutputCap,
  usesGeminiThinkingOutputCap,
  type ICompletionOptionTools,
} from '@bike4mind/llm-adapters';
import { hasReportedUsage } from '@bike4mind/services/billing/completionMeter';
import type { IncomingHttpHeaders } from 'http';
import {
  CreditHolderType,
  getTextModelCost,
  getTurnsCost,
  insufficientCreditsError,
  isShadowTier,
  readOrgModelPolicy,
  type IMessage,
  type IUserDocument,
  type ModelInfo,
  type UsageEventOperation,
  type ApiKeyBillingOwnerType,
  type ApiKeyCompletionSource,
  type ReadOrgModelPolicy,
  type SpendFreezeSubject,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  cacheRepository,
  organizationRepository,
  spendFreezeRepository,
  usageEventRepository,
} from '@bike4mind/database';
import { estimateInputTokens, estimateToolTokens } from '@bike4mind/services/cliCompletions';
import {
  assertOwnerHasCredits,
  creditService,
  latchUsage,
  type CompletionMeter,
  type CompletionUsage,
} from '@bike4mind/services';
import type { Logger } from '@bike4mind/observability';
import {
  executedModelFields,
  loadShadowTierSettings,
  recordShadowTokenUsage,
  reserveShadowTokenBudget,
  resolveShadowModelInfo,
} from '@bike4mind/services/llm/shadowTier';
import { usdToCredits, usdToCreditsStochastic } from '@bike4mind/utils';
import { assertApiKeyOrgMembership } from './assertApiKeyOrgMembership';
import { assertAiAccessAllowed } from '../auth/assertAiAccessAllowed';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';
import type { CreditLimitedFeature } from './freeTierFeatureDailyLimit';
import { createModelAdmission, isCreditsEnforced } from './modelAdmission';
import { resolveRequestUsageSource } from '../utils/resolveRequestUsageSource';
import { reserveRequestCredits, type CreditReservation } from './reserveRequestCredits';
import { resolveRequestPayer } from './resolveRequestPayer';
import { savedPayerOrgId } from './savedPayer';
import { spendFreezeSubjectForRequest, type SpendFreezeApiKey } from './spendFreezeSubject';

/**
 * Metering for routes that run a text completion outside ChatCompletionInvoke (so nothing else
 * charges it). Call order at each site: admission, reserveCompletionCredits, provider call, then
 * settleCompletion on success or reservation.refund() on a throw.
 */

export { createModelAdmission, isCreditsEnforced };

export type MeteredRequest = Parameters<typeof reserveRequestCredits>[0]['req'] & {
  apiKeyInfo?: { keyId?: string };
  headers: IncomingHttpHeaders;
  /** Captured source for asynchronous work whose original request is no longer available. */
  usageSource?: ApiKeyCompletionSource;
};

/**
 * Worst-case cost of one call: the full maxTokens, since settlement clamps to the hold. With
 * `cacheWrites` (the request carries a cache breakpoint) every input token is priced as a cache write.
 */
export function completionCeilingUsd(
  modelInfo: ModelInfo,
  messages: IMessage[],
  maxTokens: number,
  cacheWrites = false,
  tools: ICompletionOptionTools[] = []
): number {
  const inputTokens = estimateInputTokens(messages) + (tools.length > 0 ? estimateToolTokens(tools, false) : 0);
  return cacheWrites
    ? getTextModelCost(modelInfo, 0, maxTokens, 0, inputTokens, inputTokens)
    : getTextModelCost(modelInfo, inputTokens, maxTokens);
}

/** Price a direct backend call's full provider output budget, including Gemini thinking headroom. */
export function completionRequestCeilingUsd(
  modelInfo: ModelInfo,
  messages: IMessage[],
  maxTokens: number,
  tools: ICompletionOptionTools[] = []
): number {
  const providerMaxTokens = usesGeminiThinkingOutputCap(modelInfo)
    ? geminiThinkingOutputCap(modelInfo, maxTokens).maxOutputTokens
    : maxTokens;
  return completionCeilingUsd(modelInfo, messages, providerMaxTokens, false, tools);
}

function throttleUser(req: MeteredRequest) {
  return req.user
    ? {
        id: req.user.id,
        isAdmin: persistedIsAdmin(req.user),
        tags: req.user.tags,
        throttle: req.user.throttle,
      }
    : undefined;
}

/** Reserve `usd` against the caller's billing owner; a no-op hold when enforceCredits is off. */
export async function reserveCompletionCredits(
  req: MeteredRequest,
  usd: number,
  featureLabel: string,
  {
    organizationId,
    holdTtlMs,
    spendFreezeApiKey,
    freeTierFeature,
  }: {
    organizationId?: string | null;
    holdTtlMs?: number;
    spendFreezeApiKey?: SpendFreezeApiKey;
    freeTierFeature?: CreditLimitedFeature;
  } = {}
): Promise<CreditReservation> {
  const payerOrgId = (await resolveRequestPayer(req, organizationId)) ?? null;
  // Access gate and freeze run ahead of the restricted-tier cap so a moderated or paused caller is told so
  // and spends no daily token budget; reserveRequestCredits repeats both, which is harmless.
  if (req.user) assertAiAccessAllowed(req.user);
  await creditService.assertSpendNotFrozen(
    spendFreezeSubjectForRequest({ user: req.user, apiKeyInfo: req.apiKeyInfo ?? spendFreezeApiKey }, payerOrgId),
    { db: { spendFreezes: spendFreezeRepository } }
  );

  // Restricted-tier daily token cap; refused like an empty balance.
  const user = throttleUser(req);
  if (user && isShadowTier(user)) {
    const { dailyTokenCap } = await loadShadowTierSettings(adminSettingsRepository);
    if (!(await reserveShadowTokenBudget(user, dailyTokenCap, { cache: cacheRepository }))) {
      throw insufficientCreditsError(
        creditService.holdInsufficientCreditsMessage(
          featureLabel,
          0,
          Math.max(1, usdToCredits(usd)),
          Boolean(payerOrgId)
        )
      );
    }
  }
  return reserveRequestCredits({
    req,
    // Positive requests keep the minimum one-credit reservation; an explicitly free call needs none.
    requiredCredits: usd === 0 ? 0 : usdToCredits(usd),
    enforceCredits: await isCreditsEnforced(),
    featureLabel,
    billingOrganizationId: payerOrgId,
    holdTtlMs,
    spendFreezeApiKey,
    freeTierFeature,
  });
}

/**
 * The allowlisted model a restricted caller runs in place of `requested`, or undefined when the request
 * runs as asked. Only models the billing org allows qualify. Callers keep admission, the hold and the
 * response on the requested model.
 */
export async function resolveShadowSubstitute(
  req: MeteredRequest,
  requested: ModelInfo,
  models: ModelInfo[],
  { requireTools = false }: { requireTools?: boolean } = {}
): Promise<ModelInfo | undefined> {
  const user = throttleUser(req);
  if (!user || !isShadowTier(user)) return undefined;
  const organizationId = await resolveRequestPayer(req);
  const [{ allowlist }, org] = await Promise.all([
    loadShadowTierSettings(adminSettingsRepository),
    organizationId ? organizationRepository.findById(organizationId) : null,
  ]);
  const orgModelPolicy = readOrgModelPolicy(org?.modelPolicy);
  return resolveShadowModelInfo(user, requested, models, allowlist, req.logger, { requireTools, orgModelPolicy });
}

export { hasReportedUsage, latchUsage, type CompletionUsage };

/** Same pricing rule as cliCompletions' settledUsdCost. */
export function completionUsd(modelInfo: ModelInfo, usage: CompletionUsage): number {
  return usage.turnUsage?.length
    ? getTurnsCost(modelInfo, usage.turnUsage)
    : getTextModelCost(
        modelInfo,
        usage.inputTokens ?? 0,
        usage.outputTokens ?? 0,
        usage.cacheReadInputTokens ?? 0,
        usage.cacheCreationInputTokens ?? 0
      );
}

/**
 * Charge `usd` (capped at the hold) with one completion_api_usage ledger row (0 refunds with no row),
 * then record one UsageEvent with the credits actually charged. The event never fails the request.
 */
export async function settleCompletion(
  reservation: CreditReservation,
  req: MeteredRequest,
  charge: {
    model: string;
    provider: string;
    usd: number;
    /** usd prices credits on the requested model; costUsd (defaults to usd) and executed record the model that ran. */
    costUsd?: number;
    executed?: { id: string; backend: string };
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    sessionId?: string;
    feature?: 'completion_api' | 'embedding';
    apiKeyId?: string;
    /** Names the background job on the usage receipt; metadata only. */
    operation?: UsageEventOperation;
  }
): Promise<number> {
  const apiKeyId = charge.apiKeyId ?? req.apiKeyInfo?.keyId;
  // Per call, never the session id: UsageEvent rollups group by requestId, so one id shared across a
  // session's calls would merge them.
  const requestId = randomUUID();
  const source = req.apiKeyInfo ? (req.usageSource ?? resolveRequestUsageSource(req)) : undefined;
  const creditsCharged = await reservation.settle(usdToCreditsStochastic(charge.usd), {
    type: 'completion_api_usage',
    sessionId: charge.sessionId ?? requestId,
    model: charge.model,
    apiKeyId,
    // Web JWT calls keep the ledger's 'web' default; resolveRequestUsageSource would label them 'api'.
    source,
    inputTokens: charge.inputTokens,
    outputTokens: charge.outputTokens,
    cacheReadTokens: charge.cacheReadInputTokens,
    cacheWriteTokens: charge.cacheCreationInputTokens,
  });
  await usageEventRepository
    .record({
      requestId,
      userId: req.user!.id,
      ownerId: reservation.ownerId,
      ownerType: reservation.ownerType,
      sessionId: charge.sessionId,
      feature: charge.feature ?? 'completion_api',
      provider: charge.provider,
      model: charge.model,
      inputTokens: charge.inputTokens,
      outputTokens: charge.outputTokens,
      cachedInputTokens: charge.cacheReadInputTokens ?? 0,
      cacheWriteTokens: charge.cacheCreationInputTokens ?? 0,
      settledBasis: 'local',
      costUsd: charge.costUsd ?? charge.usd,
      ...executedModelFields({ id: charge.model, backend: charge.provider }, charge.executed),
      creditsCharged,
      status: 'ok',
      source,
      apiKeyId,
      ...(charge.operation ? { requestMeta: { operation: charge.operation } } : {}),
    })
    .catch(err => req.logger.warn('[meterPlatformCompletion] usage event failed', err));
  await recordShadowTokenUsage(
    throttleUser(req)!,
    charge.inputTokens +
      charge.outputTokens +
      (charge.cacheReadInputTokens ?? 0) +
      (charge.cacheCreationInputTokens ?? 0),
    { cache: cacheRepository }
  );
  return creditsCharged;
}

type CompletionMeterOptions = {
  sessionId?: string;
  organizationId?: string | null;
  systemModel?: boolean;
  /**
   * The UserApiKey behind queued work that has no request: ledger attribution and the spend freeze subject,
   * never the billing owner.
   */
  apiKeyId?: string;
  /** Admits queued work an API key asked for as an API key call when no key id is at hand; billing never reads it. */
  viaApiKey?: boolean;
  /** Apply the key's admin scope to configured feature rules for a queued call that bills its owner. */
  featureAdminRoleWithheld?: boolean;
  /** Labels the usage event of each settled call; metadata only, never read by billing. */
  operation?: UsageEventOperation;
  /** Org policy snapshot the caller already loaded; skips the meter's own org lookup. Explicit null is unrestricted. */
  orgModelPolicy?: ReadOrgModelPolicy;
  /**
   * That key's billing owner type. No longer read by the spend freeze check, which keeps the acting user for
   * every key.
   */
  apiKeyBillingOwnerType?: ApiKeyBillingOwnerType;
  /**
   * Record a UsageEvent under `user` with this lake and place no credit hold, debit or spend-freeze
   * check. For work the platform pays for on a platform lake.
   */
  recordOnly?: { dataLakeId: string };
};

/**
 * A CompletionMeter (b4m-core/services/src/billing/completionMeter.ts) for platform-key work with no
 * HTTP request (queue workers, crons, mission wakes): admits the model for `user`, reserves the
 * ceiling against the billing owner (`opts.organizationId` when given, else the user's org seat when
 * present, else the user), and settles through settleCompletion. Throws a 422 insufficient_credits
 * when the owner cannot cover the hold.
 */
export function createCompletionMeter(
  user: IUserDocument,
  logger: Logger,
  featureLabel: string,
  opts: CompletionMeterOptions = {}
): CompletionMeter {
  return createRequestCompletionMeter({ user, logger, headers: {} }, featureLabel, opts);
}

/**
 * createCompletionMeter for a route: bills like reserveCompletionCredits (an org-billed API key
 * bills its org, and the ledger keeps the key's source). Wrap the route's backend with
 * meterCompletionBackend so every call is reserved, settled or refunded.
 */
export function createRequestCompletionMeter(
  req: MeteredRequest,
  featureLabel: string,
  opts: CompletionMeterOptions = {}
): CompletionMeter {
  return async (modelInfo, messages, maxTokens, models, turns = 1, tools = []) => {
    if (opts.recordOnly)
      return recordOnlyMeterEntry(req, opts.recordOnly.dataLakeId, opts, modelInfo, messages, maxTokens, models, tools);
    const payerOrgId = (await resolveRequestPayer(req, opts.organizationId)) ?? null;
    await (
      await createModelAdmission(req.user!, models ?? [modelInfo], opts.systemModel, {
        feature: 'chat',
        viaApiKey: Boolean(req.apiKeyInfo || opts.apiKeyId || opts.viaApiKey),
        featureAdminRoleWithheld: opts.featureAdminRoleWithheld,
        // A model the platform picks is not held to the org's model policy; the call still bills the payer.
        organizationId: opts.systemModel ? null : payerOrgId,
        orgModelPolicy: opts.orgModelPolicy,
      })
    ).assert(modelInfo.id);
    const ceilingUsd = completionCeilingUsd(modelInfo, messages, maxTokens, false, tools);
    const reservation = await reserveCompletionCredits(req, ceilingUsd * turns, featureLabel, {
      organizationId: payerOrgId,
      spendFreezeApiKey: opts.apiKeyId ? { keyId: opts.apiKeyId } : undefined,
      freeTierFeature: opts.systemModel ? undefined : 'chat',
    });
    return {
      refund: () => reservation.refund(),
      settle: usage =>
        settleCompletion(reservation, req, {
          model: modelInfo.id,
          provider: modelInfo.backend,
          // No reported usage means the adapter could not count it; charge one turn's ceiling rather than
          // nothing (not the whole multi-turn hold, which assumes every tool round-trip ran).
          usd: hasReportedUsage(usage) ? completionUsd(modelInfo, usage) : ceilingUsd,
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          cacheReadInputTokens: usage.cacheReadInputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens,
          sessionId: opts.sessionId,
          apiKeyId: opts.apiKeyId,
          operation: opts.operation,
        }),
    };
  };
}

async function recordOnlyMeterEntry(
  req: MeteredRequest,
  dataLakeId: string,
  opts: CompletionMeterOptions,
  modelInfo: ModelInfo,
  messages: Parameters<CompletionMeter>[1],
  maxTokens: number,
  models: ModelInfo[] | undefined,
  tools: Parameters<CompletionMeter>[5]
): Promise<Awaited<ReturnType<CompletionMeter>>> {
  const user = req.user!;
  await (
    await createModelAdmission(user, models ?? [modelInfo], opts.systemModel, {
      feature: 'chat',
      viaApiKey: Boolean(req.apiKeyInfo || opts.apiKeyId || opts.viaApiKey),
      featureAdminRoleWithheld: opts.featureAdminRoleWithheld,
      organizationId: null,
    })
  ).assert(modelInfo.id);
  const ceilingUsd = completionCeilingUsd(modelInfo, messages, maxTokens, false, tools);
  return {
    refund: async () => {},
    settle: async usage => {
      await usageEventRepository
        .record({
          requestId: randomUUID(),
          userId: user.id,
          ownerId: user.id,
          ownerType: CreditHolderType.User,
          sessionId: opts.sessionId,
          dataLakeId,
          feature: 'completion_api',
          provider: modelInfo.backend,
          model: modelInfo.id,
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          cachedInputTokens: usage.cacheReadInputTokens ?? 0,
          cacheWriteTokens: usage.cacheCreationInputTokens ?? 0,
          settledBasis: 'local',
          costUsd: hasReportedUsage(usage) ? completionUsd(modelInfo, usage) : ceilingUsd,
          creditsCharged: 0,
          status: 'ok',
          source: 'system',
          ...(opts.operation ? { requestMeta: { operation: opts.operation } } : {}),
        })
        .catch(err => req.logger.warn('[meterPlatformCompletion] usage event failed', err));
      return 0;
    },
  };
}

/**
 * Pre-enqueue gate for queued platform-key work billed later through createCompletionMeter: refuses
 * (403 spend_frozen) when the user or the billing owner is frozen, then (422 insufficient_credits) when
 * the billing owner - the org seat when present, else the user - has no credits or the member is at
 * their org cap. Only the freeze applies when enforceCredits is off. `payer` is the account the queued
 * work was started with (org id, null = the user), already validated; omit it for the user's saved payer.
 */
export async function assertOwnerCanAfford(user: IUserDocument, payer?: string | null): Promise<void> {
  const organizationId = payer === undefined ? await savedPayerOrgId(user) : (payer ?? undefined);
  await assertCanAfford(user, organizationId, { userId: user.id, organizationId: organizationId ?? null });
}

/**
 * assertOwnerCanAfford for work a route runs inline through createRequestCompletionMeter: gates the owner
 * the request bills (resolveRequestPayer), so an API key's billing owner is checked, not the
 * key holder's org seat.
 */
export async function assertRequestCanAfford(req: MeteredRequest): Promise<void> {
  const organizationId = await resolveRequestPayer(req);
  await assertCanAfford(
    req.user!,
    organizationId,
    spendFreezeSubjectForRequest(req, organizationId ?? null),
    Boolean(req.apiKeyInfo)
  );
}

async function assertCanAfford(
  user: IUserDocument,
  organizationId: string | undefined,
  freezeSubject: SpendFreezeSubject,
  isApiKeyCaller = false
): Promise<void> {
  // Same order as reserveRequestCredits, which re-checks it when the queued work reserves.
  await creditService.assertSpendNotFrozen(freezeSubject, { db: { spendFreezes: spendFreezeRepository } });
  if (!(await isCreditsEnforced())) return;
  const org = organizationId ? await organizationRepository.findById(organizationId) : null;
  // Same refusal reserveRequestCredits' assertBillable raises at hold time; checked here so a departed
  // key holder gets the 400 before the caller claims any work.
  assertApiKeyOrgMembership({ billingOrg: org, billingUser: user, isApiKeyCaller });
  if (org && creditService.isMemberAtOrOverCap(org, user.id)) {
    throw insufficientCreditsError(creditService.MEMBER_CREDIT_CAP_MESSAGE);
  }
  assertOwnerHasCredits(org ?? user);
}
