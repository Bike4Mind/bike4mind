import {
  CREDITS_PER_USD_COST,
  CreditHolderType,
  isAdminAssistantGateOpen,
  usdToCredits,
  type CheapLaneTurn,
  type ICreditHolder,
  type ICreditHolderMethods,
  type ICreditTransactionRepository,
  type IOrganizationDocument,
  type IOrganizationRepository,
  type IUserDocument,
  type QuestErrorCode,
} from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';
import {
  checkNewAccountSpendCap,
  deductCreditsWithOrgSupport,
  getMemberCreditCap,
  getMemberCreditPeriodEnd,
  getMemberUsedCredits,
  isMemberCreditCapExceeded,
  subtractCredits,
  type DeductTextGenerationCreditsParams,
  type NewAccountSpendCapAdapters,
} from '../creditService';
import { recordKeySpendSafely, type KeySpendMeterDb } from '../billing/keyMonthlySpendCap';
import { notifyOrgEvent } from '../organizationService/orgEventObserver';
import type { ChatCreditHold, ChatCreditHolds } from './chatCreditHold';
import { buildMemberCreditCapMessage } from './insufficientCreditsMessage';

/**
 * Who pays for one chat turn (ChatCompletionProcess). The turn's hold, its refund, its settlement
 * and the ledger rows that record them all go through the payer, so a new kind of payer is one
 * more case here rather than a branch at every billing site in the pipeline.
 */
export type ChatPayer = UserChatPayer | OrganizationChatPayer | PlatformChatPayer;

export type UserChatPayer = ChatPayerOperations & {
  kind: 'user';
  ownerType: CreditHolderType.User;
  organization: null;
};

export type OrganizationChatPayer = ChatPayerOperations & {
  kind: 'organization';
  ownerType: CreditHolderType.Organization;
  organization: IOrganizationDocument;
};

/**
 * The platform pays an admin assistant turn out of the admin AI budget. Its balance is virtual: the
 * budget hold in credits, so the turn's credit math (hold, per-round cap, settlement) runs unchanged and
 * the turn can never spend past what the budget reserved. No credit ledger row is written; the turn's
 * cost settles the budget hold and is recorded as an admin AI attempt by the host.
 * It also pays a cheap-lane turn of an account that is out of credits, out of CheapLaneBudget.
 */
export type PlatformChatPayer = ChatPayerOperations & {
  kind: 'platform';
  /** Usage attribution only: the admin whose turn it is. Nothing moves on their balance. */
  ownerType: CreditHolderType.User;
  organization: null;
};

/** Which admin AI budget window refused a platform-paid turn. */
export type AdminAssistantBudgetLimit = 'monthly' | 'feature_daily' | 'feature_calls' | 'actor_daily';

export type AdminAssistantBudgetRefusal = {
  refused: true;
  limit: AdminAssistantBudgetLimit;
  /** Null when the limit is configured to 0, which no window reset lifts. */
  resetsAt: Date | null;
  /**
   * Set when the configured limit is smaller than the least one turn must hold, so no reset admits a
   * turn either: the limit has to be raised.
   */
  belowOneTurn?: { limitUsd: number; turnUsd: number };
};

export type AdminAssistantTurnUsage = {
  costUsd: number;
  model: string | undefined;
  inputTokens: number;
  outputTokens: number;
  sessionId: string;
  questId: string;
};

export type AdminAssistantBudgetHold = {
  refused: false;
  holdUsd: number;
  /** Charges the turn's actual cost (at most the hold), releases the rest and records the turn. */
  settle(usage: AdminAssistantTurnUsage): Promise<void>;
  /** Nothing reached the provider: releases the whole hold and the turn's call. */
  release(): Promise<void>;
  /**
   * A provider call may have run but the turn ends without settling (a stuck or failed turn): keeps the
   * whole hold charged and records the turn with its cost unknown, so the spend can only be over-counted.
   */
  abandon(): Promise<void>;
};

export type AdminAssistantBudgetPlan = {
  /** The model every platform-paid turn runs on, whatever the client asked for. */
  model: string;
  /** Holds `preferredUsd`, or failing that `minimumUsd`; refuses when neither fits. */
  reserve(amounts: {
    preferredUsd: number;
    minimumUsd: number;
  }): Promise<AdminAssistantBudgetHold | AdminAssistantBudgetRefusal>;
};

/**
 * The host's admin AI budget for admin assistant turns (packages/server-utils/src/admin/ai/
 * adminAssistantBudget.ts), injected because b4m-core cannot reach it.
 */
export type AdminAssistantBudget = {
  /** Null when the platform does not pay for the assistant (adminAiConfig): the turn bills as usual. */
  open(input: { userId: string }): Promise<AdminAssistantBudgetPlan | null>;
};

export type PlatformBudgetHold = AdminAssistantBudgetHold;

/**
 * The host's daily budget for cheap-lane turns of accounts that are out of credits
 * (packages/server-utils/src/billing/cheapLaneBudget.ts).
 */
export type CheapLaneBudget = {
  /** Holds `preferredUsd`, or failing that `minimumUsd`; refuses when neither fits. */
  reserve(amounts: {
    preferredUsd: number;
    minimumUsd: number;
  }): Promise<PlatformBudgetHold | { refused: true; refusal: ChatPayerRefusal }>;
};

/**
 * Why a hold is freed without settling: `unspent` when no provider call can have run, `abandoned` when
 * one may have (the platform then keeps the whole hold, since it has nothing to bill a late settlement to).
 */
export type ChatHoldRelease = 'unspent' | 'abandoned';

/** What a payer refuses a turn with: the message shown in the reply, and the quest error code it lands with. */
export type ChatPayerRefusal = { message: string; code: QuestErrorCode };

/** What a turn is expected to cost, priced before anything is held. */
export type ChatPayerEstimate = {
  /** The hold this turn reserves. */
  requiredCredits: number;
  /** The unshrunk ceiling the per-member cap is checked on (see memberCreditCap.ts). */
  capCheckCredits: number;
  /** The turn against the cheap lane, for the new-account spend cap; absent counts it as before the lane existed. */
  cheapLane?: CheapLaneTurn;
};

export type ChatLimitRefusalDetails = { reason: 'member_cap'; requiredCredits: number };

/** The aggregate `tool_usage` ledger row a settlement writes for the turn's tool charges. */
export type ChatToolUsageEntry = {
  model: string | undefined;
  sessionId: string;
  questId: string;
  credits: number;
  description: string;
  apiKeyId?: string;
};

export type ChatTextUsageEntry = Omit<DeductTextGenerationCreditsParams, 'type' | 'user' | 'organization'>;

type ChatPayerOperations = {
  ownerId: string;
  /** The in-memory balance mid-turn credit gates read (the hold-time snapshot once synced). */
  balance(): number;
  /** Mirrors a balance read back from the store, so mid-turn tool gates see the reduced balance. */
  syncBalance(currentCredits: number): void;
  /**
   * This payer's own pre-hold limits (an org member's cap, a new account's spend cap, the platform's
   * admin AI budget). Returns the refusal shown to the user, or null when the turn may go on to reserve.
   */
  checkCanAfford(
    estimate: ChatPayerEstimate,
    onLimitRefusal: (details: ChatLimitRefusalDetails) => Promise<void>
  ): Promise<ChatPayerRefusal | null>;
  /**
   * Takes `credits` from the balance before the turn runs. A throw means the outcome is unknown: the hold has
   * then been returned if it applied, or is left for the expired-hold sweep.
   */
  holdCredits(credits: number): Promise<ICreditHolder | null>;
  /** Returns the open hold in full, at most once; a no-op with none open. */
  returnHeldCredits(): Promise<void>;
  /**
   * Closes the hold for a turn that used `usedCredits` by moving the balance by `delta` (positive refunds,
   * negative charges), and resolves to the holder, or null when nothing moved. `delta` counts the credits
   * held; when the sweep already returned them the turn is charged for them again. With no open hold it
   * just moves the balance. After a throw the hold can still be returned.
   */
  settleHeldCredits(usedCredits: number, delta: number): Promise<ICreditHolder | null>;
  /**
   * Leaves the held credits as the charge for a served turn whose settlement failed, so the sweep does not
   * return them. A no-op with no hold open.
   */
  keepHeldCredits(): Promise<void>;
  /** The text ledger row for a turn whose balance already moved (the hold and its reconciliation). */
  recordTextUsage(entry: ChatTextUsageEntry, currentCreditHolder: ICreditHolder | null): Promise<void>;
  /** The aggregate tool ledger row for a turn whose balance already moved. */
  recordToolUsage(entry: ChatToolUsageEntry, currentCreditHolder: ICreditHolder | null): Promise<void>;
  /**
   * The turn ends without settling (refunded, aborted, refused after checkCanAfford): frees anything
   * checkCanAfford held outside the balance. Called after the balance refund; a no-op for credit payers.
   */
  releaseHold(release: ChatHoldRelease): Promise<void>;
};

export type ChatPayerDeps = {
  user: IUserDocument;
  /** The organization the request is billed to, already validated by the route that named it. */
  organization: IOrganizationDocument | null | undefined;
  db: {
    users: ICreditHolderMethods;
    organizations: IOrganizationRepository;
    chatCreditHolds: ChatCreditHolds;
    creditTransactions?: ICreditTransactionRepository;
    newAccountSpendCap: NewAccountSpendCapAdapters;
    /** Meters each ledger row a key's turn writes. Optional: wired only where an API key can start a turn. */
    keySpend?: KeySpendMeterDb;
  };
  logger: ILogger;
};

/**
 * The platform pays when the host opened an admin assistant budget plan for this turn (see
 * openAdminAssistantBudget); otherwise an org named on the request pays; otherwise the platform pays a
 * cheap-lane turn admitted with its own budget; otherwise the requester does.
 */
export function resolveChatPayer(
  deps: ChatPayerDeps & {
    adminAssistantBudget?: AdminAssistantBudgetPlan | null;
    cheapLaneBudget?: CheapLaneBudget | null;
  }
): ChatPayer {
  const { adminAssistantBudget } = deps;
  if (adminAssistantBudget) {
    return platformPayer(deps, {
      reserve: async amounts => {
        const reserved = await adminAssistantBudget.reserve(amounts);
        return reserved.refused
          ? {
              refused: true,
              refusal: { message: buildAdminAiBudgetRefusalMessage(reserved), code: 'admin_ai_budget_exhausted' },
            }
          : reserved;
      },
    });
  }
  if (deps.organization) return organizationPayer(deps, deps.organization);
  return deps.cheapLaneBudget ? platformPayer(deps, deps.cheapLaneBudget) : userPayer(deps);
}

/**
 * Opens the platform's budget for this turn only when the session's surface is the admin assistant AND
 * the requesting user passes the admin assistant gate now, from the server-loaded session and user. A
 * forged surface from anyone else gets null, so the turn bills them as usual.
 */
export async function openAdminAssistantBudget(input: {
  session: { surface?: string | null; userId?: unknown };
  user: { isAdmin?: boolean | null; id: string };
  budget: AdminAssistantBudget | undefined;
}): Promise<AdminAssistantBudgetPlan | null> {
  if (!input.budget || !isAdminAssistantGateOpen(input.session, input.user)) return null;
  return input.budget.open({ userId: input.user.id });
}

function requireCreditTransactions(deps: ChatPayerDeps): ICreditTransactionRepository {
  if (!deps.db.creditTransactions) throw new Error('Credit transactions are not available to record chat usage');
  return deps.db.creditTransactions;
}

function sharedOperations(
  deps: ChatPayerDeps,
  owner: { ownerId: string; ownerType: CreditHolderType; holderMethods: ICreditHolderMethods }
): Pick<
  ChatPayerOperations,
  | 'holdCredits'
  | 'returnHeldCredits'
  | 'settleHeldCredits'
  | 'keepHeldCredits'
  | 'recordTextUsage'
  | 'recordToolUsage'
  | 'releaseHold'
> {
  return {
    ...storedHoldOperations(deps, owner),
    releaseHold: async () => {},
    recordTextUsage: async (entry, currentCreditHolder) => {
      await deductCreditsWithOrgSupport(
        { ...entry, type: 'text_generation_usage', user: deps.user, organization: deps.organization ?? null },
        {
          db: {
            creditTransactions: requireCreditTransactions(deps),
            users: deps.db.users,
            organizations: deps.db.organizations,
          },
        },
        { skipBalanceUpdate: true, currentCreditHolder: currentCreditHolder ?? undefined }
      );
      await meterKeySpend(deps, entry.apiKeyId, entry.credits);
    },
    recordToolUsage: async (entry, currentCreditHolder) => {
      await subtractCredits(
        {
          type: 'tool_usage',
          model: entry.model,
          sessionId: entry.sessionId,
          questId: entry.questId,
          ownerId: owner.ownerId,
          ownerType: owner.ownerType,
          credits: entry.credits,
          description: entry.description,
          source: 'web',
          apiKeyId: entry.apiKeyId,
        },
        {
          db: { creditTransactions: requireCreditTransactions(deps) },
          creditHolderMethods: owner.holderMethods,
          skipBalanceUpdate: true,
          currentCreditHolder: currentCreditHolder ?? undefined,
        }
      );
      await meterKeySpend(deps, entry.apiKeyId, entry.credits);
    },
  };
}

function storedHoldOperations(
  deps: ChatPayerDeps,
  owner: { ownerId: string; ownerType: CreditHolderType; holderMethods: ICreditHolderMethods }
): Pick<ChatPayerOperations, 'holdCredits' | 'returnHeldCredits' | 'settleHeldCredits' | 'keepHeldCredits'> {
  const { ownerId, ownerType, holderMethods } = owner;
  const moveBalance = (delta: number) => holderMethods.incrementCredits(ownerId, delta);
  let open: { hold: ChatCreditHold; credits: number } | null = null;

  const returnHeldCredits = async () => {
    if (!open) return;
    const { hold, credits } = open;
    // Claimed before the await: a settlement that comes later charges the turn in full.
    open = null;
    const returned = await hold.release(() => moveBalance(credits));
    if (!returned) deps.logger.warn('No open credit hold to return', { holdId: hold.id, ownerId, ownerType, credits });
  };

  return {
    holdCredits: async credits => {
      const hold = deps.db.chatCreditHolds.open({
        ownerId,
        ownerType: ownerType === CreditHolderType.Organization ? ownerType : CreditHolderType.User,
        userId: deps.user.id,
        organizationId: ownerType === CreditHolderType.Organization ? ownerId : null,
        reservedCredits: credits,
      });
      open = { hold, credits };
      try {
        return await hold.take(() => moveBalance(-credits));
      } catch (holdError) {
        await returnHeldCredits().catch((returnError: unknown) => {
          deps.logger.error('Failed to return an unconfirmed credit hold - left for the expired-hold sweep', {
            holdId: hold.id,
            ownerId,
            ownerType,
            credits,
            error: returnError instanceof Error ? returnError.message : String(returnError),
          });
        });
        throw holdError;
      }
    },
    returnHeldCredits,
    settleHeldCredits: async (usedCredits, delta) => {
      const move = async (amount: number) => (amount === 0 ? null : moveBalance(amount));
      if (!open) return move(delta);
      const { hold, credits } = open;
      const holder = await hold.settle(usedCredits, stillHeld => move(stillHeld ? delta : delta - credits));
      open = null;
      return holder;
    },
    keepHeldCredits: async () => {
      if (!open) return;
      const { hold } = open;
      open = null;
      await hold.keep();
    },
  };
}

async function meterKeySpend(deps: ChatPayerDeps, apiKeyId: string | undefined, credits: number): Promise<void> {
  if (deps.db.keySpend) await recordKeySpendSafely(apiKeyId, credits, deps.db.keySpend, deps.logger);
}

function userPayer(deps: ChatPayerDeps): UserChatPayer {
  const { user } = deps;
  const owner = { ownerId: user.id, ownerType: CreditHolderType.User, holderMethods: deps.db.users } as const;
  return {
    kind: 'user',
    organization: null,
    ownerId: owner.ownerId,
    ownerType: owner.ownerType,
    ...sharedOperations(deps, owner),
    balance: () => user.currentCredits ?? 0,
    syncBalance: currentCredits => {
      user.currentCredits = currentCredits;
    },
    checkCanAfford: async ({ requiredCredits, cheapLane }) => {
      const message = await checkNewAccountSpendCap(
        {
          user,
          requestedCredits: requiredCredits,
          billedToOrganization: false,
          logger: deps.logger,
          ...(cheapLane ? { cheapLane } : {}),
        },
        deps.db.newAccountSpendCap
      );
      return message === null ? null : { message, code: 'insufficient_credits' };
    },
  };
}

function organizationPayer(deps: ChatPayerDeps, organization: IOrganizationDocument): OrganizationChatPayer {
  const { user } = deps;
  const owner = {
    ownerId: organization.id,
    ownerType: CreditHolderType.Organization,
    holderMethods: deps.db.organizations,
  } as const;
  return {
    kind: 'organization',
    organization,
    ownerId: owner.ownerId,
    ownerType: owner.ownerType,
    ...sharedOperations(deps, owner),
    balance: () => organization.currentCredits,
    syncBalance: currentCredits => {
      organization.currentCredits = currentCredits;
    },
    // Enforced at pre-flight, before debiting the org pool: by settlement the reply has streamed
    // and the balance has moved, so a cap throw there could only break usage tracking.
    checkCanAfford: async ({ capCheckCredits }, onLimitRefusal) => {
      if (!isMemberCreditCapExceeded(organization, user.id, capCheckCredits)) return null;
      await onLimitRefusal({ reason: 'member_cap', requiredCredits: capCheckCredits });
      await notifyOrgEvent({
        type: 'member_cap_check',
        organizationId: organization.id,
        userId: user.id,
        refused: true,
      });
      return {
        message: buildMemberCreditCapMessage({
          used: getMemberUsedCredits(organization, user.id),
          // Non-null: isMemberCreditCapExceeded is false whenever no cap applies.
          cap: getMemberCreditCap(organization, user.id)!,
          resetsAt: getMemberCreditPeriodEnd(),
          organizationName: organization.name,
        }),
        code: 'insufficient_credits',
      };
    },
  };
}

/**
 * Rounds the platform hold prefers to cover: the cap-check ceiling prices one round, and an assistant
 * turn usually runs a tool round or two before it answers. The per-round cap stops the turn at the hold.
 */
export const PLATFORM_HOLD_ROUNDS = 3;

const creditsToCostUsd = (credits: number) => credits / CREDITS_PER_USD_COST;

function platformPayer(deps: ChatPayerDeps, budget: CheapLaneBudget): PlatformChatPayer {
  const { user, logger } = deps;
  let hold: PlatformBudgetHold | null = null;
  let balance = 0;
  let toolCredits = 0;
  let heldCredits = 0;
  const moveBalance = (delta: number): ICreditHolder => {
    balance += delta;
    return { currentCredits: balance };
  };
  // Claimed before the await, so a release racing a settlement cannot both close the hold.
  const takeHold = () => {
    const taken = hold;
    hold = null;
    return taken;
  };
  return {
    kind: 'platform',
    organization: null,
    ownerId: user.id,
    ownerType: CreditHolderType.User,
    balance: () => balance,
    syncBalance: currentCredits => {
      balance = currentCredits;
    },
    // Never falls back to the user's credits: a refused budget refuses the turn.
    checkCanAfford: async ({ requiredCredits, capCheckCredits }) => {
      const minimumUsd = creditsToCostUsd(requiredCredits);
      const reserved = await budget.reserve({
        minimumUsd,
        preferredUsd: Math.max(minimumUsd, creditsToCostUsd(capCheckCredits) * PLATFORM_HOLD_ROUNDS),
      });
      if (reserved.refused) return reserved.refusal;
      hold = reserved;
      balance = Math.max(requiredCredits, usdToCredits(reserved.holdUsd));
      return null;
    },
    holdCredits: async credits => {
      heldCredits = credits;
      return moveBalance(-credits);
    },
    returnHeldCredits: async () => {
      moveBalance(heldCredits);
      heldCredits = 0;
    },
    settleHeldCredits: async (_usedCredits, delta) => {
      heldCredits = 0;
      return moveBalance(delta);
    },
    keepHeldCredits: async () => {
      heldCredits = 0;
    },
    recordToolUsage: async entry => {
      toolCredits += entry.credits;
    },
    recordTextUsage: async entry => {
      const settling = takeHold();
      if (!settling) {
        logger.warn('Platform-paid turn settled with no open budget hold; its cost is not counted', {
          questId: entry.questId,
        });
        return;
      }
      await settling.settle({
        costUsd: creditsToCostUsd(entry.credits + toolCredits),
        model: entry.model,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        sessionId: entry.sessionId,
        questId: entry.questId,
      });
    },
    releaseHold: async release => {
      const releasing = takeHold();
      if (!releasing) return;
      await (release === 'unspent' ? releasing.release() : releasing.abandon());
    },
  };
}

const ADMIN_AI_BUDGET_LIMIT_NAME: Record<Exclude<AdminAssistantBudgetLimit, 'feature_calls'>, string> = {
  monthly: 'The monthly admin AI budget',
  feature_daily: "The admin assistant's daily budget",
  actor_daily: 'Your daily admin assistant budget',
};

const formatUsd = (usd: number) => `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;

const ADMIN_AI_BUDGET_LIMIT_COPY: Record<AdminAssistantBudgetLimit, string> = {
  monthly: 'The monthly admin AI budget is used up',
  feature_daily: "The admin assistant's daily budget is used up",
  feature_calls: "The admin assistant's daily turn limit is reached",
  actor_daily: 'Your daily admin assistant budget is used up',
};

/** Names the limit and when it lifts. The platform paid for this turn, so it never suggests buying credits. */
export function buildAdminAiBudgetRefusalMessage(
  refusal: Pick<AdminAssistantBudgetRefusal, 'limit' | 'resetsAt' | 'belowOneTurn'>
) {
  const { belowOneTurn } = refusal;
  if (belowOneTurn && refusal.limit !== 'feature_calls') {
    return (
      `${ADMIN_AI_BUDGET_LIMIT_NAME[refusal.limit]} (${formatUsd(belowOneTurn.limitUsd)}) is below what one turn ` +
      `can cost (up to ${formatUsd(belowOneTurn.turnUsd)}). Raise it in the admin AI settings (adminAiConfig) ` +
      'to use the assistant.'
    );
  }
  const lead = ADMIN_AI_BUDGET_LIMIT_COPY[refusal.limit];
  if (!refusal.resetsAt) {
    return `${lead}: it is set to 0 in the admin AI settings (adminAiConfig). Raise it there to use the assistant.`;
  }
  const resets = `${refusal.resetsAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return `${lead}. It resets at ${resets}.`;
}
