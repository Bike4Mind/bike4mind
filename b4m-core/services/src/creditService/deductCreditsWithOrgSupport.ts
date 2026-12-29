import {
  CreditHolderType,
  ICreditHolder,
  ICreditHolderMethods,
  ICreditTransactionRepository,
  IOrganizationDocument,
  IOrganizationRepository,
  IUserDocument,
  isOrgServiceAccountOf,
  type CompletionRunAttribution,
  type CompletionSource,
} from '@bike4mind/common';
import { notifyOrgEvent } from '../organizationService/orgEventObserver';
import { subtractCredits, SubtractCreditsParameters } from './subtractCredits';

/**
 * Base parameters for credit deduction with organization support, shared by
 * every deduction type. Quest-scoped types add a `questId` (see
 * DeductCreditsWithOrgSupportParams); quest-less types (e.g. sound effects)
 * use this base directly.
 */
export interface DeductCreditsCommonParams {
  /** The user performing the action */
  user: IUserDocument;
  /** The organization (if any) to deduct credits from */
  organization: IOrganizationDocument | null | undefined;
  /** Number of credits to deduct */
  credits: number;
  /** Session ID for tracking */
  sessionId: string;
  /** Model used for the operation */
  model: string;
  /**
   * Where this deduction originated. Recorded on the credit transaction so
   * reports can break down usage by surface. Defaults to 'web' since this
   * helper is invoked from web/agent chat-completion paths (image/video/text).
   */
  source?: CompletionSource;
  /** The UserApiKey that authenticated the charged request; undefined for JWT/internal callers. */
  apiKeyId?: string;
  /**
   * The completion run this charge was claimed against, recorded as `metadata.run` so the run's usage
   * read counts it as settled (CreditTransactionRepository.completionRunSpend). Set only by a caller
   * that checked the run's owner.
   */
  run?: CompletionRunAttribution;
}

/**
 * Base parameters for quest-scoped credit deductions (image/video/text).
 */
export interface DeductCreditsWithOrgSupportParams extends DeductCreditsCommonParams {
  /** Quest ID for tracking */
  questId: string;
}

/**
 * Parameters for image generation credit deduction
 */
export interface DeductImageGenerationCreditsParams extends DeductCreditsWithOrgSupportParams {
  type: 'image_generation_usage';
}

/**
 * Parameters for image edit credit deduction
 */
export interface DeductImageEditCreditsParams extends DeductCreditsWithOrgSupportParams {
  type: 'image_edit_usage';
}

/**
 * Parameters for video generation credit deduction
 */
export interface DeductVideoGenerationCreditsParams extends DeductCreditsWithOrgSupportParams {
  type: 'video_generation_usage';
}

/**
 * Parameters for a tool's provider cost billed outside a chat turn (web_search, web_fetch on the
 * stateless tool routes). `model` names the provider-and-tool that incurred it, e.g.
 * `serpapi-web_search`, never a chat model. The quest id is a synthetic per-call id.
 */
export interface DeductToolUsageCreditsParams extends DeductCreditsWithOrgSupportParams {
  type: 'tool_usage';
}

/**
 * Parameters for text generation credit deduction
 */
export interface DeductTextGenerationCreditsParams extends DeductCreditsWithOrgSupportParams {
  type: 'text_generation_usage';
  /** The completion applied the cheap lane to this personally billed charge. */
  cheapLane?: true;
  /** Input tokens used */
  inputTokens: number;
  /** Output tokens used */
  outputTokens: number;
  /** Prompt-cache tokens, disjoint from inputTokens */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Parameters for sound-effects credit deduction. Quest-less: sound generation
 * is a stateless API call with only a synthetic sessionId, so it extends the
 * common base rather than the quest-scoped one.
 */
export interface DeductSoundEffectsCreditsParams extends DeductCreditsCommonParams {
  type: 'sound_effects_usage';
}

/**
 * Parameters for text-to-speech credit deduction. Quest-less, like sound effects.
 */
export interface DeductTtsCreditsParams extends DeductCreditsCommonParams {
  type: 'text_to_speech_usage';
}

/**
 * Parameters for speech-to-text credit deduction. Quest-less and always user-billed:
 * transcription has no organization pool (see the transcribe route).
 */
export interface DeductSpeechToTextCreditsParams extends DeductCreditsCommonParams {
  type: 'speech_to_text_usage';
}

/**
 * Parameters for music-generation credit deduction. Quest-less, like sound
 * effects: music generation is a stateless API call with only a synthetic
 * sessionId, so it extends the common base rather than the quest-scoped one.
 */
export interface DeductMusicGenerationCreditsParams extends DeductCreditsCommonParams {
  type: 'music_generation_usage';
}

/**
 * Parameters for decision credit deduction. Quest-less: POST /api/v1/decisions
 * is a stateless synchronous call, so it extends the common base.
 */
export interface DeductDecisionCreditsParams extends DeductCreditsCommonParams {
  type: 'decision_usage';
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Quest-less text completion on a platform key outside chat (e.g. lattice chat, AI file edit). */
export interface DeductCompletionApiUsageCreditsParams extends DeductCreditsCommonParams {
  type: 'completion_api_usage';
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Union type of all deduction parameter types
 */
export type DeductCreditsParams =
  | DeductImageGenerationCreditsParams
  | DeductImageEditCreditsParams
  | DeductVideoGenerationCreditsParams
  | DeductToolUsageCreditsParams
  | DeductTextGenerationCreditsParams
  | DeductSoundEffectsCreditsParams
  | DeductTtsCreditsParams
  | DeductSpeechToTextCreditsParams
  | DeductMusicGenerationCreditsParams
  | DeductDecisionCreditsParams
  | DeductCompletionApiUsageCreditsParams;

/**
 * Database adapters required for credit deduction.
 *
 * `users` only needs `ICreditHolderMethods` (incrementCredits method),
 * not the full `IUserRepository`, so the utility works with the
 * partial repository types used in ChatCompletionProcess.
 */
export interface DeductCreditsAdapters {
  db: {
    creditTransactions: ICreditTransactionRepository;
    users: ICreditHolderMethods;
    organizations: IOrganizationRepository;
  };
}

/**
 * Deduct credits with full organization support.
 *
 * This utility centralizes credit deduction logic and handles:
 * 1. Determining whether to deduct from user or organization
 * 2. Updating AND persisting userDetails tracking within the organization
 * 3. Calling subtractCredits with the appropriate parameters
 *
 * @param params - The deduction parameters including user, organization, and credit details
 * @param adapters - Database adapters for credit operations
 */
/**
 * Optional options for credit deduction.
 * Used when the balance has already been adjusted atomically (reservation pattern).
 */
export interface DeductCreditsOptions {
  /**
   * If true, skip the balance update (incrementCredits call).
   * The transaction record will still be created for audit trail purposes.
   * When skipBalanceUpdate is true, you must provide currentCreditHolder.
   */
  skipBalanceUpdate?: boolean;
  /**
   * The current credit holder entity after reconciliation, required when skipBalanceUpdate is true.
   */
  currentCreditHolder?: ICreditHolder;
}

export async function deductCreditsWithOrgSupport(
  params: DeductCreditsParams,
  adapters: DeductCreditsAdapters,
  options?: DeductCreditsOptions
): Promise<void> {
  const { user, organization, credits, sessionId, model, type } = params;
  const source: CompletionSource = params.source ?? 'web';

  let ownerId = user.id;
  let ownerType = CreditHolderType.User;
  let creditHolderMethods: ICreditHolderMethods = adapters.db.users;

  if (organization) {
    const memberDetails = organization.userDetails?.find(u => u.id === user.id);
    ownerId = organization.id;
    ownerType = CreditHolderType.Organization;
    creditHolderMethods = adapters.db.organizations;

    // No per-member cap check guards the tracking below: this is the settlement write, and
    // the cap is enforced at reservation (see isMemberCreditCapExceeded, used by
    // ChatCompletionProcess/cliCompletions pre-flight). Throwing here cannot block an
    // already-served request - it only skips the usage tracking below, freezing `usedCredits`
    // at 0 forever so the cap can never trip (#1536). Always track.

    // The org's service account (org-owned API keys) is not a member: it gets no `userDetails`
    // row and no per-member budget (getMemberCreditCap); its usage is on each key.
    if (!isOrgServiceAccountOf(user, organization.id)) {
      // Self-heal a member with no `userDetails` row - one added before grant-point seeding existed
      // (see `ensureUserDetails`). The positional $inc below cannot create a missing row, so without
      // this their usage is never tracked and `maxCreditsPerMember` never trips for them. Idempotent
      // and only writes when the row is actually absent, so already-tracked members pay nothing extra.
      if (!memberDetails) {
        await adapters.db.organizations.ensureUserDetails(organization.id, {
          id: user.id,
          email: user.email ?? user.username,
          name: user.name,
        });
      }

      // Atomically increment per-user usage tracking within the organization.
      // Uses $inc to avoid race conditions with concurrent requests.
      await adapters.db.organizations.updateUserDetails(organization.id, user.id, {
        creditsDelta: credits,
        lastCreditUsedAt: new Date(),
      });
      await notifyOrgEvent({ type: 'member_cap_check', organizationId: organization.id, userId: user.id });
    }
  }

  const baseParams = {
    ownerId,
    ownerType,
    credits,
    sessionId,
    model,
    source,
    apiKeyId: params.apiKeyId,
    ...(params.run && { metadata: { run: params.run } }),
  };

  let transactionParams: SubtractCreditsParameters;

  if (type === 'text_generation_usage') {
    transactionParams = {
      ...baseParams,
      type: 'text_generation_usage',
      ...(params.cheapLane && ownerType === CreditHolderType.User
        ? { metadata: { ...baseParams.metadata, cheapLane: true } }
        : {}),
      questId: params.questId,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens,
      cacheWriteTokens: params.cacheWriteTokens,
    };
  } else if (type === 'sound_effects_usage') {
    // Quest-less: sound effects has no questId.
    transactionParams = { ...baseParams, type: 'sound_effects_usage' };
  } else if (type === 'text_to_speech_usage') {
    // Quest-less: speech is a stateless API call, like sound effects.
    transactionParams = { ...baseParams, type: 'text_to_speech_usage' };
  } else if (type === 'speech_to_text_usage') {
    // Quest-less: transcription is a stateless API call, like speech synthesis.
    transactionParams = { ...baseParams, type: 'speech_to_text_usage' };
  } else if (type === 'music_generation_usage') {
    // Quest-less: music generation has no questId.
    transactionParams = { ...baseParams, type: 'music_generation_usage' };
  } else if (type === 'decision_usage' || type === 'completion_api_usage') {
    // Quest-less: decisions and completions have no questId.
    transactionParams = {
      ...baseParams,
      type,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens,
      cacheWriteTokens: params.cacheWriteTokens,
    };
  } else {
    // Quest-scoped image/edit/video/tool types; questId is guaranteed by their param shape.
    transactionParams = {
      ...baseParams,
      type,
      questId: params.questId,
    } as SubtractCreditsParameters;
  }

  await subtractCredits(transactionParams, {
    db: {
      creditTransactions: adapters.db.creditTransactions,
    },
    creditHolderMethods,
    skipBalanceUpdate: options?.skipBalanceUpdate,
    currentCreditHolder: options?.currentCreditHolder,
  });
}
