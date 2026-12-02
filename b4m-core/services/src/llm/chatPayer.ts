import {
  CreditHolderType,
  type ICreditHolder,
  type ICreditHolderMethods,
  type ICreditTransactionRepository,
  type IOrganizationDocument,
  type IOrganizationRepository,
  type IUserDocument,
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
import { notifyOrgEvent } from '../organizationService/orgEventObserver';
import { buildMemberCreditCapMessage } from './insufficientCreditsMessage';

/**
 * Who pays for one chat turn (ChatCompletionProcess). The turn's hold, its refund, its settlement
 * and the ledger rows that record them all go through the payer, so a new kind of payer is one
 * more case here rather than a branch at every billing site in the pipeline.
 */
export type ChatPayer = UserChatPayer | OrganizationChatPayer;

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

/** What a turn is expected to cost, priced before anything is held. */
export type ChatPayerEstimate = {
  /** The hold this turn reserves. */
  requiredCredits: number;
  /** The unshrunk ceiling the per-member cap is checked on (see memberCreditCap.ts). */
  capCheckCredits: number;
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
  /** The credit store the balance moves on. */
  holderMethods: ICreditHolderMethods;
  /** The in-memory balance mid-turn credit gates read (the hold-time snapshot once synced). */
  balance(): number;
  /** Mirrors a balance read back from the store, so mid-turn tool gates see the reduced balance. */
  syncBalance(currentCredits: number): void;
  /**
   * This payer's own pre-hold limits (an org member's cap, a new account's spend cap). Returns the
   * refusal shown to the user, or null when the turn may go on to reserve.
   */
  checkCanAfford(
    estimate: ChatPayerEstimate,
    onLimitRefusal: (details: ChatLimitRefusalDetails) => Promise<void>
  ): Promise<string | null>;
  /** Moves the stored balance by `delta` credits: negative holds or charges, positive refunds. */
  incrementCredits(delta: number): Promise<ICreditHolder | null>;
  /** The text ledger row for a turn whose balance already moved (the hold and its reconciliation). */
  recordTextUsage(entry: ChatTextUsageEntry, currentCreditHolder: ICreditHolder | null): Promise<void>;
  /** The aggregate tool ledger row for a turn whose balance already moved. */
  recordToolUsage(entry: ChatToolUsageEntry, currentCreditHolder: ICreditHolder | null): Promise<void>;
};

export type ChatPayerDeps = {
  user: IUserDocument;
  /** The organization the request is billed to, already validated by the route that named it. */
  organization: IOrganizationDocument | null | undefined;
  db: {
    users: ICreditHolderMethods;
    organizations: IOrganizationRepository;
    creditTransactions?: ICreditTransactionRepository;
    newAccountSpendCap: NewAccountSpendCapAdapters;
  };
  logger: ILogger;
};

/** An org named on the request pays; otherwise the requester does. */
export function resolveChatPayer(deps: ChatPayerDeps): ChatPayer {
  return deps.organization ? organizationPayer(deps, deps.organization) : userPayer(deps);
}

function requireCreditTransactions(deps: ChatPayerDeps): ICreditTransactionRepository {
  if (!deps.db.creditTransactions) throw new Error('Credit transactions are not available to record chat usage');
  return deps.db.creditTransactions;
}

function sharedOperations(
  deps: ChatPayerDeps,
  owner: { ownerId: string; ownerType: CreditHolderType; holderMethods: ICreditHolderMethods }
): Pick<ChatPayerOperations, 'incrementCredits' | 'recordTextUsage' | 'recordToolUsage'> {
  return {
    incrementCredits: delta => owner.holderMethods.incrementCredits(owner.ownerId, delta),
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
    },
  };
}

function userPayer(deps: ChatPayerDeps): UserChatPayer {
  const { user } = deps;
  const owner = { ownerId: user.id, ownerType: CreditHolderType.User, holderMethods: deps.db.users } as const;
  return {
    kind: 'user',
    organization: null,
    ...owner,
    ...sharedOperations(deps, owner),
    balance: () => user.currentCredits ?? 0,
    syncBalance: currentCredits => {
      user.currentCredits = currentCredits;
    },
    checkCanAfford: ({ requiredCredits }) =>
      checkNewAccountSpendCap(
        { user, requestedCredits: requiredCredits, billedToOrganization: false, logger: deps.logger },
        deps.db.newAccountSpendCap
      ),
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
    ...owner,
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
      return buildMemberCreditCapMessage({
        used: getMemberUsedCredits(organization, user.id),
        // Non-null: isMemberCreditCapExceeded is false whenever no cap applies.
        cap: getMemberCreditCap(organization, user.id)!,
        resetsAt: getMemberCreditPeriodEnd(),
        organizationName: organization.name,
      });
    },
  };
}
