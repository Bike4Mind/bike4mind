import {
  NotFoundError,
  requestPublicLakeScope,
  setFreeTierDailyCreditHeaders,
  type CheapLaneRequest,
  type IUserDocument,
  type ModelSwitchReason,
  type SessionTurnModelSwitch,
} from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { spendFreezeRepository } from '@bike4mind/database/models/billing/SpendFreezeModel';
import type { Logger } from '@bike4mind/observability';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { adminRoleWithheldFor, requesterScopedUsers } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { requestTurnAuth } from '@bike4mind/server-utils/auth/turnAuth';
import {
  checkFreeTierDailySpendCap,
  isFreeTierDailyCapError,
} from '@bike4mind/server-utils/billing/freeTierDailyCapGate';
import {
  admitCheapLaneTurn,
  pickCheapLaneSwitchModel,
  type CheapLaneAdmission,
} from '@bike4mind/server-utils/billing/cheapLane';
import { checkFreeTierFeatureDailyLimit } from '@bike4mind/server-utils/billing/freeTierFeatureDailyLimit';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import type { ApiKeyInfo } from '@bike4mind/server-utils/cli/auth';
import { apiKeyToolsDeniedFor } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import type { ActiveSubscriptionsRequest } from '@bike4mind/server-utils/entitlements/activeSubscriptions';
import { fileInputsAllowedFor } from '@bike4mind/server-utils/files/fileScopes';
import type { RequestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import type { GetOrCreateSessionParams } from '@bike4mind/server-utils/managers/sessionManager';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import {
  getDefaultChatCompletionOptions,
  getSharedTokenizer,
} from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import {
  NO_COMPLETION_QUOTA,
  admitRequestCompletion,
  type CompletionQuotaGrant,
} from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { assertKeyMonthlySpendWithinCap } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import type { ChatCompletionFeature, QuestStartBodySchema, featureNames } from '@bike4mind/services/llm';
import { ChatCompletionInvoke } from '@bike4mind/services/llm/ChatCompletionInvoke';
import { SQSService } from '@bike4mind/utils/queue';
import type { z } from 'zod';

/**
 * The transport-agnostic half of a session turn, shared by `POST /api/chat` (pages/api/chat.ts) and
 * `POST /api/v1/turns` (chatCompletion/external/turnsRoute.ts): the spend gates, the session
 * lookup, the identity prompt and the quest invoke. Each route keeps its own body mapping, auth,
 * rate limits and what happens to the quest afterwards.
 *
 * Must stay off the Fargate-only graph (questProcessor, the Express app): /api/chat is a Lambda.
 */

export type QuestStartParams = z.infer<typeof QuestStartBodySchema>;

type TurnApiKey = Pick<
  ApiKeyInfo,
  | 'keyId'
  | 'scopes'
  | 'billingOwnerType'
  | 'ownerUntrusted'
  | 'unpaidAccountLimits'
  | 'oauthExchangeClientId'
  | 'explicitScopeOnly'
>;

export type SessionTurnCaller = {
  user: IUserDocument;
  apiKeyInfo?: TurnApiKey;
  logger: Logger;
};

type InvokeArgs = Parameters<ChatCompletionInvoke['invoke']>[0];
type InvokeBody = InvokeArgs['body'];
type CompletionOptions = ConstructorParameters<typeof ChatCompletionInvoke>[0];

/**
 * The refusals every turn door runs before it writes anything, in this order: AI access,
 * spend freeze, the key's monthly cap (opt-in), the cheap-lane rate limit, the free-tier daily cap, the
 * free-tier chat limit. The freeze goes first so a frozen caller is not told to wait for the daily reset.
 * With `admit`, the untrusted-key quota is admitted last; the caller must release the returned grant. With `model`, the
 * turn is resolved against the cheap lane (packages/server-utils/src/billing/cheapLane.ts) and
 * `onCheapLane` receives the result for a caller that runs the turn itself. With `onModelSwitch`, a turn that
 * either daily limit refuses or the balance cannot pay for moves to a cheap-lane model when one is open to the
 * account, and the caller must run the model it is given; a request made with an API key is never moved.
 */
export async function runSessionTurnGates({
  caller,
  billingOrganizationId,
  enforceKeyMonthlySpendCap = false,
  subscriptionsMemo,
  responseHeaders,
  admit,
  model,
  onCheapLane,
  onModelSwitch,
}: {
  caller: SessionTurnCaller;
  billingOrganizationId: string | null | undefined;
  enforceKeyMonthlySpendCap?: boolean;
  subscriptionsMemo?: ActiveSubscriptionsRequest;
  /** Receives the free-tier daily credit headers before the quota is admitted, as a 429 also carries them. */
  responseHeaders: { setHeader(name: string, value: number | string): unknown };
  admit?: { holdSlot: boolean };
  /** The model the turn bills, when the door knows it. */
  model?: string;
  onCheapLane?: (admission: CheapLaneAdmission) => void;
  onModelSwitch?: (modelSwitch: SessionTurnModelSwitch) => void;
}): Promise<CompletionQuotaGrant> {
  const { user, logger } = caller;
  assertAiAccessAllowed(user);
  await assertSpendNotFrozen(spendFreezeSubjectForRequest(caller, billingOrganizationId ?? null), {
    db: { spendFreezes: spendFreezeRepository },
  });
  if (enforceKeyMonthlySpendCap) await assertKeyMonthlySpendWithinCap(caller.apiKeyInfo?.keyId, keySpendMeterDb);
  const admitToLane = (request: CheapLaneRequest | undefined) =>
    admitCheapLaneTurn({
      user,
      request,
      billingOrganizationId,
      ...(subscriptionsMemo ? { req: subscriptionsMemo } : {}),
      logger,
    });
  // The overall cap, then the chat limit: either refusal can move the turn to the lane, which only the first holds.
  const checkDailyLimits = async (admission: CheapLaneAdmission) => {
    const turn = {
      user,
      ...(subscriptionsMemo ? { req: subscriptionsMemo } : {}),
      billingOrganizationId,
      logger,
      ...(admission.turn ? { cheapLane: admission.turn } : {}),
    };
    setFreeTierDailyCreditHeaders(responseHeaders, await checkFreeTierDailySpendCap({ ...turn, usageEventRepository }));
    await checkFreeTierFeatureDailyLimit({ ...turn, feature: 'chat' });
  };

  const requested = await admitToLane(model ? { model, webSession: !caller.apiKeyInfo } : undefined);
  const switchToLane = async (
    reason: ModelSwitchReason
  ): Promise<{ admission: CheapLaneAdmission; change: SessionTurnModelSwitch } | undefined> => {
    const { apiKeyInfo } = caller;
    if (!onModelSwitch || !model || apiKeyInfo || requested.inLane) return undefined;
    const to = await pickCheapLaneSwitchModel({
      user,
      laneModels: requested.turn?.laneModels ?? [],
      viaApiKey: Boolean(apiKeyInfo),
      logger,
    });
    if (!to) return undefined;
    const admission = await admitToLane({ model: to, webSession: true });
    return admission.inLane ? { admission, change: { from: model, to, reason } } : undefined;
  };
  let switched = requested.outOfCredits ? await switchToLane('out_of_credits') : undefined;
  await checkDailyLimits(switched?.admission ?? requested).catch(async (error: unknown) => {
    if (switched || !isFreeTierDailyCapError(error)) throw error;
    switched = await switchToLane('daily_limit');
    if (!switched) throw error;
    // The lane has its own ceiling, whose refusal replaces the first one.
    return checkDailyLimits(switched.admission);
  });
  onCheapLane?.(switched?.admission ?? requested);
  if (switched) {
    logger.info('[CHEAP_LANE] Turn moved to a cheap-lane model', switched.change);
    onModelSwitch?.(switched.change);
  }
  if (!admit) return NO_COMPLETION_QUOTA;
  return admitRequestCompletion(caller, admit);
}

type SessionLookup = Pick<GetOrCreateSessionParams, 'fabFileIds' | 'messageFileIds' | 'messageOnlyFileIds' | 'origin'>;

export type SessionTurnInput = {
  caller: SessionTurnCaller;
  billingOrganizationId: string | null | undefined;
  /** The route's invoke body; `sessionId` is set from the resolved session. */
  body: Omit<InvokeBody, 'sessionId'>;
  sessionId: string;
  /**
   * Look the session up with the caller's write access before invoking; an unknown, malformed or
   * unwritable id is a 404 and nothing is created. Without it, ChatCompletionInvoke's own check
   * answers instead (404 unknown, 403 unwritable).
   */
  lookupSession?: SessionLookup;
  /** Inject the base identity prompt unless the session authors its own. Needs `lookupSession`. */
  injectBaseIdentity?: boolean;
  /** Point the caller's `lastNotebookId` (the web app's reopen cursor) at this session. */
  updateLastNotebook?: boolean;
  /** Replaces the default `apiKeyToolsDeniedFor(caller)`. */
  deniedTools?: string[];
  publicLakes?: Parameters<typeof requestPublicLakeScope>[1];
  visitId?: string;
  /** Where the request came from (requestOrigin), carried on the turn for usage analytics. */
  requestOrigin?: RequestOrigin;
  /** Called from invoke with the quest's start params; without it they are only captured. */
  dispatch?: (params: QuestStartParams) => Promise<void>;
  completion?: {
    gpcSignalDetected?: boolean;
    features?: Map<featureNames, ChatCompletionFeature>;
    /** Re-read the owner by id with the role this request carries (tools run in this process). */
    scopeUserRereads?: boolean;
  };
  /** The model of a free try the door granted (modelTrial.ts); never from a request body. */
  grantedModelId?: string;
};

/** Creates the turn's quest without running it. A refusal inside invoke comes back as a settled error quest. */
export async function createSessionTurn(input: SessionTurnInput) {
  const { caller, billingOrganizationId, body, completion } = input;
  const { user, apiKeyInfo, logger } = caller;
  const fileInputsAllowed = fileInputsAllowedFor(caller);

  let sessionId = input.sessionId;
  let session: Awaited<ReturnType<typeof lookUpWritableSession>>['session'] | undefined;
  let asyncPromises: Promise<unknown>[] = [];
  if (input.lookupSession) {
    ({ session, sessionId, asyncPromises } = await lookUpWritableSession(
      caller,
      sessionId,
      input.lookupSession,
      fileInputsAllowed
    ));
  }

  let extraContextMessages: { role: 'system'; content: string }[] = [];
  if (input.injectBaseIdentity) {
    if (!session) throw new Error('injectBaseIdentity needs lookupSession');
    const [{ sessionWillInjectAuthoredPrompt }, { loadBaseIdentitySystemPromptMessages }] = await Promise.all([
      import('@bike4mind/server-utils/utils/sessionSystemPromptResolver'),
      import('@bike4mind/server-utils/utils/systemPrompts/loader'),
    ]);
    // A session with its own authored prompt keeps its persona.
    if (!(await sessionWillInjectAuthoredPrompt(session, { user, logger }))) {
      extraContextMessages = await loadBaseIdentitySystemPromptMessages(logger);
    }
  }

  let questStartParams: QuestStartParams | undefined;
  const completionOptions: CompletionOptions = {
    ...getDefaultChatCompletionOptions(),
    queue: new SQSService(),
    tokenizer: getSharedTokenizer(logger),
    user,
    sessionId,
    logger,
    ...(completion?.gpcSignalDetected !== undefined ? { gpcSignalDetected: completion.gpcSignalDetected } : {}),
    ...(completion?.features ? { features: completion.features } : {}),
    ...(input.grantedModelId ? { grantedModelId: input.grantedModelId } : {}),
    invokeLambda: async params => {
      questStartParams = params;
      await input.dispatch?.(params);
    },
  };
  if (completion?.scopeUserRereads) {
    completionOptions.db = { ...completionOptions.db, users: requesterScopedUsers(caller, completionOptions.db.users) };
  }

  const turnAuth = requestTurnAuth(caller);
  const publicLakeScope = requestPublicLakeScope(Boolean(apiKeyInfo), input.publicLakes);
  const deniedTools = input.deniedTools ?? apiKeyToolsDeniedFor(caller);
  const invoker = new ChatCompletionInvoke(completionOptions);
  const quest = await invoker.invoke({
    body: {
      ...body,
      sessionId,
      ...(extraContextMessages.length > 0
        ? { extraContextMessages: [...extraContextMessages, ...(body.extraContextMessages ?? [])] }
        : {}),
      organizationId: billingOrganizationId,
      ...(deniedTools.length > 0 ? { deniedTools } : {}),
      ...(apiKeyInfo ? { enabledPlatformMcpConnections: undefined } : {}),
    },
    userId: user.id,
    ...turnAuth,
    apiKeyBillingOwnerType: apiKeyInfo?.billingOwnerType,
    oauthClientId: apiKeyInfo?.oauthExchangeClientId,
    adminRoleWithheld: adminRoleWithheldFor(apiKeyInfo),
    fileInputsAllowed,
    publicLakeScope,
    contributedToolNames: premiumLlmToolNames,
    ...(input.visitId !== undefined ? { visitId: input.visitId } : {}),
    ...input.requestOrigin,
  });
  if (!quest) throw new NotFoundError('Failed to create quest');

  if (input.updateLastNotebook) asyncPromises.push(userRepository.update({ id: user.id, lastNotebookId: sessionId }));

  return {
    quest,
    questStartParams: questStartParams as QuestStartParams | undefined,
    sessionId,
    session,
    asyncPromises,
    invoker,
    completionOptions,
    turnAuth,
    fileInputsAllowed,
    publicLakeScope,
  };
}

async function lookUpWritableSession(
  caller: SessionTurnCaller,
  sessionId: string,
  lookup: SessionLookup,
  fileInputsAllowed: boolean
) {
  const { user, apiKeyInfo, logger } = caller;
  const [{ mongoose }, { getOrCreateSession }, { default: defineAbilityFor }] = await Promise.all([
    import('@bike4mind/database/mongoose'),
    import('@bike4mind/server-utils/managers/sessionManager'),
    import('@bike4mind/server-utils/auth/ability'),
  ]);
  // A malformed id is just another session the caller cannot reach, not a cast failure.
  if (!mongoose.isValidObjectId(sessionId)) throw new NotFoundError('Session not found');
  // With a session id this only looks up (write access via the ability) and never creates.
  return getOrCreateSession({
    sessionId,
    fabFileIds: fileInputsAllowed ? lookup.fabFileIds : [],
    // An API-key turn keeps its files per-run.
    ...(apiKeyInfo ? {} : { messageFileIds: lookup.messageFileIds, messageOnlyFileIds: lookup.messageOnlyFileIds }),
    origin: lookup.origin,
    user,
    ability: defineAbilityFor(user),
    logger,
  });
}
