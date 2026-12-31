import { randomUUID } from 'node:crypto';
import { Config } from '@bike4mind/server-utils/utils/config';
/**
 * POST /api/v1/image-generations - queue an image generation; the caller polls the returned quest.
 * Also served at the legacy `/api/ai/generate-image` (pages/api/ai/generate-image.ts re-exports this).
 *
 * Auth mode, the `ai:generate` scope and body validation all come from `generateImageContract`.
 * The scope lets a least-privilege image-only key drive the whole POST -> poll GET /api/v1/quests/{id}
 * flow (the poll endpoint already accepts ai:generate). `callbackUrl` replaces the poll with a push
 * (server/generationCallback).
 */

import { recordRequestFeatureAttempt } from '@server/analytics/featureOperationAttempt';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import {
  chatMessageResponseSchema,
  generateImageContract,
  GenerateImageIvokeParams,
  redactChatMessageForViewer,
  redactSessionForClient,
} from '@bike4mind/common';
import { getOrCreateSession } from '@bike4mind/server-utils/managers/sessionManager';
import { resolveSessionOrigin } from '@server/managers/sessionOrigin';
import { resolveMediaBillingOrgId } from '@server/billing/resolveMediaBillingOrgId';
import { assertNoStrayBillingOrgKeys, resolveBillingOrgInput } from '@bike4mind/server-utils/utils/orgAccess';
import { questRepository } from '@bike4mind/database/models/content/QuestModel';
import type { PromptResolution } from '@server/utils/resolveImagePrompt';
import { armGenerationCallback, resolveGenerationCallback } from '@server/generationCallback/armGenerationCallback';
import { assertReferenceImagesSupported } from '@server/utils/assertReferenceImagesSupported';
import { adminRoleWithheldFor } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { isModelRequiresSubscriptionError } from '@bike4mind/services/llm/modelAdmission';
import type { ImageGenerationRun } from '@bike4mind/services/llm/ImageGeneration';
import { checkFreeTierDailySpendCap } from '@bike4mind/server-utils/billing/freeTierDailyCapGate';
import { checkFreeTierFeatureDailyLimit } from '@bike4mind/server-utils/billing/freeTierFeatureDailyLimit';
import { assertRunBudgetHeadroom } from '@bike4mind/server-utils/billing/runBudgetClaim';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { resolvePaidCallRun } from '@server/completionRuns/paidCallRun';

const handler = nextRouteForContract(generateImageContract).post(async (req, res) => {
  assertAiAccessAllowed(req.user);
  const body = req.validated;

  req.logger.updateMetadata({
    userId: req.user?.id,
    userEmail: req.user?.email,
    bodyKeys: Object.keys(req.body || {}).join(', '),
    model: body.model,
    size: body.size,
    width: body.width,
    height: body.height,
    aspectRatio: body.aspect_ratio,
    sessionId: body.sessionId,
    questId: body.questId,
    referenceImageCount: body.referenceImageFabFileIds?.length ?? 0,
    n: body.n,
    quality: body.quality,
    style: body.style,
    responseFormat: body.response_format,
    promptPreview: body.prompt.substring(0, 100) + '...',
    promptResolution: body.prompt_resolution ?? 'auto',
  });

  assertReferenceImagesSupported(body.model, body.referenceImageFabFileIds, 'generate', body.fabFileIds);

  // Loud rejection before any session or billing work: the schemas strip unknown keys, so a
  // billing-org-shaped stray would otherwise vanish and bill the caller's saved payer.
  assertNoStrayBillingOrgKeys(req.body);
  // organization_id is the request alias; only the mapped value goes on to the queue.
  const requestedOrgId = resolveBillingOrgInput(body);

  const {
    sessionId: reqSessionId,
    sessionName,
    callbackUrl,
    prompt_resolution: resolutionMode,
    organization_id: _orgAlias,
    run: requestedRun,
    ...invokeParams
  } = body;
  const callback = await resolveGenerationCallback(req, callbackUrl);

  // Before getOrCreateSession, so a refused payer or someone else's run never leaves behind a new, empty
  // notebook. The run's headroom is checked later, in invoke, once the render's price is known.
  // A run bills the account it is bound to, so the charge lands where the run's usage read looks for it.
  // Otherwise an org-billed API key bills its org; null = personal, undefined = the caller's own org.
  const paidRun = await resolvePaidCallRun(req, requestedRun, requestedOrgId);
  const effectiveOrgId = paidRun ? paidRun.billingOrganizationId : await resolveMediaBillingOrgId(req, requestedOrgId);
  // Also before getOrCreateSession, and never in the queue worker: a redelivered message was admitted here.
  await checkFreeTierDailySpendCap({
    user: req.user,
    req,
    billingOrganizationId: effectiveOrgId,
    usageEventRepository,
    logger: req.logger,
  });
  await checkFreeTierFeatureDailyLimit({
    user: req.user,
    feature: 'image',
    billingOrganizationId: effectiveOrgId,
    req,
    logger: req.logger,
  });
  // The worker's credit hold claims the run budget; this only refuses up front what cannot fit.
  const run: ImageGenerationRun | undefined = paidRun && {
    attribution: paidRun.attribution,
    assertHeadroom: credits => assertRunBudgetHeadroom(paidRun.attribution.runId, credits),
  };

  const { sessionId, asyncPromises, session } = await getOrCreateSession({
    sessionId: reqSessionId,
    sessionName: sessionName,
    projectId: invokeParams.projectId,
    user: req.user,
    ability: req.ability,
    logger: req.logger,
    origin: resolveSessionOrigin(req),
  });

  try {
    const originalPrompt = body.prompt;
    // 'literal' callers own their prompt (agents, pipelines): skip the resolver entirely so the
    // model receives it unchanged, bar ImageGeneration's truncation to the model's prompt limit; the
    // 'fresh' intent also stops the prior image being carried forward, except for models that
    // require an input image (ImageGeneration.ts).
    const shouldResolvePrompt = !!originalPrompt && resolutionMode !== 'literal';

    // Resolve the prompt against session history (text + image). Runs whenever the session has any
    // prior turn so coreference ("different variant", "make it darker") and text-grounded follow-ups
    // ("now generate the logo we discussed") both bind correctly. The pre-computed session summary
    // is included as long-term context - it's generated by the chat path's SummarizeNotebookFeature
    // and stored on the Session doc, so passing it costs zero extra DB calls or LLM calls.
    // Loaded at first use: the resolver reaches the utils and llm-adapters roots.
    const promptResolver = shouldResolvePrompt ? await import('@server/utils/resolveImagePrompt') : undefined;
    const recentMessages = promptResolver
      ? await questRepository.getMostRecentChatHistory(sessionId, promptResolver.HISTORY_LOOKBACK)
      : [];
    const sessionSummary = session?.contextSummary || session?.summary || null;
    const resolution: PromptResolution = promptResolver
      ? await promptResolver.resolveImagePrompt({
          originalPrompt,
          recentMessages,
          sessionSummary,
          logger: req.logger,
          endUserId: req.user?.id,
          execution: { id: randomUUID(), stage: Config.STAGE },
        })
      : { rewrittenPrompt: originalPrompt ?? '', intent: 'fresh' };

    // For continuation prompts ("different variant", "the logo we discussed"), the rewrite is
    // non-optional - the user's literal text doesn't carry the subject and the image model would
    // hallucinate without it. So we always use the rewrittenPrompt for continuations, regardless of
    // the prompt_enhancement tool toggle - only an explicit prompt_resolution: 'literal' opts out. The
    // toggle only controls rewriting of self-contained 'fresh' prompts, where opting out to keep
    // literal words is a valid user choice.
    const promptEnhancementEnabled = body.tools?.includes('prompt_enhancement') ?? false;
    const shouldUseRewrittenPrompt =
      shouldResolvePrompt && (resolution.intent === 'continuation' || promptEnhancementEnabled);
    const effectivePrompt = shouldUseRewrittenPrompt ? resolution.rewrittenPrompt : (originalPrompt ?? '');
    const promptWasEnhanced = shouldUseRewrittenPrompt && effectivePrompt !== originalPrompt;

    // INVARIANT: the top-level `intent` and `promptEnhancement.intent` must always reflect the same
    // resolver decision. They serve different lifecycles - top-level is the transit value carried
    // through the SQS queue into `process()` for image carryforward gating; the nested copy is the
    // persisted value on the Quest used by the UI banner. Both are derived from `resolution.intent`
    // here at construction time and must not be mutated independently downstream.
    const enhancedBody: GenerateImageIvokeParams = {
      ...invokeParams,
      sessionId,
      organizationId: effectiveOrgId,
      prompt: effectivePrompt,
      intent: resolution.intent,
      promptEnhancement: originalPrompt
        ? {
            originalPrompt,
            enhancedPrompt: effectivePrompt,
            promptWasEnhanced,
            intent: resolution.intent,
          }
        : undefined,
    };

    req.logger.log(`[DEBUG API] Calling imageGeneration.invoke...`);
    const startTime = performance.now();

    // Loaded at first use: the service module carries every image provider and its SDK.
    const { getImageGeneration } = await import('@bike4mind/server-utils/imageGenerations/imageGeneration');
    const quest = await getImageGeneration().invoke({
      adminRoleWithheld: adminRoleWithheldFor(req.apiKeyInfo),
      apiKeyId: req.apiKeyInfo?.keyId,
      apiKeyBillingOwnerType: req.apiKeyInfo?.billingOwnerType,
      userId: req.user.id,
      body: enhancedBody,
      run,
    });

    const endTime = performance.now();
    await recordRequestFeatureAttempt(req, {
      feature: 'image_generation',
      operationId: quest.id,
      outcomeSource: 'quest',
    });

    await armGenerationCallback(quest.id, callback, req.logger);

    req.logger.updateMetadata({
      duration: `${endTime - startTime}ms`,
      questStatus: quest?.status,
      questType: quest?.type,
      hasReply: !!quest?.reply,
      hasImages: !!quest?.images?.length,
      intent: resolution.intent,
      promptEnhancementEnabled,
      promptWasEnhanced,
      usedRewrittenPrompt: shouldUseRewrittenPrompt,
    });

    req.logger.log(`[DEBUG API] imageGeneration.invoke completed in ${endTime - startTime}ms`);

    await Promise.all(asyncPromises);

    const response = {
      // A retry by questId can settle a turn owned by someone else, so the turn goes out as the chat routes send it.
      quest: chatMessageResponseSchema.parse(redactChatMessageForViewer(quest, session.userId === req.user.id)),
      session: redactSessionForClient(session),
      originalPrompt,
      enhancedPrompt: effectivePrompt,
      promptWasEnhanced,
      intent: resolution.intent,
    };

    return res.json(response);
  } catch (error) {
    const details = {
      error,
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      userId: req.user?.id,
    };
    // A free-tier caller picking a paid-only model is their plan, not a fault: warn, and the error
    // handler still answers 403. Every other admission refusal stays at error (same rule as ChatCompletionInvoke).
    if (isModelRequiresSubscriptionError(error)) {
      req.logger.warn(`[DEBUG API] generate-image refused: model requires a paid plan`, details);
    } else {
      req.logger.error(`[DEBUG API] Error in generate-image endpoint:`, details);
    }
    throw error;
  }
});

export default handler;
