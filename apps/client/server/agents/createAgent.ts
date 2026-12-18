import { agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { withTransaction } from '@bike4mind/db-core';
import {
  BadRequestError,
  AGENT_LIMIT_REACHED_ERROR_CODE,
  CreditHolderType,
  IAgent,
  IAgentCapabilities,
  IAgentDocument,
  IUserDocument,
  UserLevelType,
} from '@bike4mind/common';
import { addCredits } from '@bike4mind/services/creditService/addCredits';
import { subtractCredits } from '@bike4mind/services/creditService/subtractCredits';
import { AgentValidationError, validateAgentUpdate } from '@server/utils/agentValidation';
import { Logger } from '@bike4mind/observability';

const moduleLogger = new Logger({ metadata: { service: 'createAgent' } });

const AGENT_LIMITS: Record<UserLevelType, number> = {
  DemoUser: 2,
  PaidUser: 10,
  VIPUser: 20,
  ManagerUser: 50,
  AdminUser: Infinity,
};

/**
 * Per-tier agent count cap. Throws BadRequestError with `errorCode: agent_limit_reached` when the
 * user already owns their tier's maximum. Every agent-creating path calls it before writing:
 * createAgent below and POST /api/agents/create-from-context.
 */
export async function assertAgentLimit(user: { id: string; level?: UserLevelType | null }) {
  const activeCount = await agentRepository.countByUserId(user.id);
  const limit = AGENT_LIMITS[user.level ?? 'DemoUser'];
  if (activeCount >= limit) {
    throw new BadRequestError(`Agent limit reached for your tier (${limit} max)`, {
      errorCode: AGENT_LIMIT_REACHED_ERROR_CODE,
    });
  }
}

/**
 * Validates and creates an agent owned by `userId`, enforcing the per-tier agent cap and, when
 * `useOwnCredits` is set, funding it from the owner through a ledgered transfer (the same
 * `creditTransaction` rows as POST /api/agents/[id]/transfer-credits) in the same transaction.
 * Without `useOwnCredits` the agent always starts at 0, so a request can't create an unpaid balance.
 * Shared by POST /api/agents and POST /api/v1/agents. Throws BadRequestError on any rejection: an
 * AgentValidationError for an invalid body field, and the tier cap carries `errorCode: agent_limit_reached`.
 * `label` renames a field in an error message and `logger` is the request logger for the model catalog lookup (see validateAgentUpdate).
 */
export async function createAgent(
  agentData: Partial<IAgent>,
  creator: IUserDocument,
  label?: (field: string) => string,
  logger?: Parameters<typeof validateAgentUpdate>[3]
) {
  const userId = creator.id;

  // Validate required fields
  if (!agentData.name) {
    throw new AgentValidationError('Agent name is required');
  }

  // Normalizes agentData in place, so the fields below read the validated values.
  await validateAgentUpdate(agentData, creator, label, logger);

  // Always use a default description if empty or undefined
  // This ensures the MongoDB schema validation passes
  const description = agentData.description?.trim() ? agentData.description.trim() : 'No description provided';

  // Parse capabilities if provided as an object
  let capabilitiesObj: IAgentCapabilities = {
    triggerWords: agentData.triggerWords || ['@help'],
    responseStyle: 'friendly',
    specialBehaviors: [],
  };

  if (agentData.capabilities && agentData.capabilities.length > 0) {
    try {
      const parsedCapabilities = JSON.parse(agentData.capabilities[0]);
      capabilitiesObj = {
        ...capabilitiesObj,
        ...parsedCapabilities,
      };
    } catch (parseError) {
      moduleLogger.error('Error parsing capabilities JSON', { error: parseError });
    }
  }

  const fundOwnCredits = agentData.useOwnCredits === true;
  const seedCredits = fundOwnCredits ? (agentData.currentCredits ?? 0) : 0;
  if (typeof seedCredits !== 'number' || !Number.isFinite(seedCredits) || seedCredits < 0) {
    throw new AgentValidationError('currentCredits must be a non-negative number');
  }

  // Use a transaction to handle credit deduction if using own credits
  // to ensure atomicity between deducting user credits and creating the agent
  return withTransaction(async () => {
    const user = await userRepository.findById(userId);

    if (!user) {
      throw new BadRequestError('User not found');
    }

    await assertAgentLimit({ id: userId, level: user.level });

    let updatedUserCredits = user.currentCredits || 0;

    // The read and the debit run in this transaction's session, so a concurrent write to the user
    // raises a WriteConflict and withTransaction retries against the fresh balance.
    if (seedCredits > 0 && (user.currentCredits || 0) < seedCredits) {
      throw new BadRequestError(
        `Insufficient credits. You have ${user.currentCredits || 0} credits, but tried to allocate ${seedCredits}.`
      );
    }

    // Extract and ensure string types for visual properties
    const visualStyle: string = agentData.visual?.style || 'modern';
    const visualGenerationPrompt: string = agentData.visual?.generationPrompt || '';

    // Prepare the agent data with proper type safety
    const agentCreateData = {
      name: agentData.name!, // We validated this above
      description,
      userId: userId,
      ...(agentData.projectId && { projectId: agentData.projectId }),
      triggerWords: agentData.triggerWords || ['@help'],
      isPublic: agentData.isPublic || false,
      capabilities: [
        JSON.stringify({
          triggerWords: capabilitiesObj.triggerWords,
          responseStyle: capabilitiesObj.responseStyle,
          specialBehaviors: capabilitiesObj.specialBehaviors,
        }),
      ],
      systemPrompt: agentData.systemPrompt || '', // Add system prompt support
      ...(agentData.preferredModel && { preferredModel: agentData.preferredModel }),
      ...(agentData.preferredImageModel && { preferredImageModel: agentData.preferredImageModel }),
      ...(agentData.temperature !== undefined && { temperature: agentData.temperature }),
      ...(agentData.maxTokens !== undefined && { maxTokens: agentData.maxTokens }),
      // Orchestration fields. Presence of ANY field routes the agent through
      // the ReAct executor with the inline permission card.
      ...(agentData.allowedTools && { allowedTools: agentData.allowedTools }),
      ...(agentData.deniedTools && { deniedTools: agentData.deniedTools }),
      ...(agentData.maxIterations && { maxIterations: agentData.maxIterations }),
      ...(agentData.defaultThoroughness && { defaultThoroughness: agentData.defaultThoroughness }),
      ...(agentData.confidenceGateThreshold !== undefined && {
        confidenceGateThreshold: agentData.confidenceGateThreshold,
      }),
      ...(agentData.confidenceGateMode && { confidenceGateMode: agentData.confidenceGateMode }),
      ...(agentData.confidenceGateSelfReport !== undefined && {
        confidenceGateSelfReport: agentData.confidenceGateSelfReport,
      }),
      ...(agentData.defaultVariables && { defaultVariables: agentData.defaultVariables }),
      ...(agentData.exclusiveMcpServers && { exclusiveMcpServers: agentData.exclusiveMcpServers }),
      ...(agentData.fallbackModels && { fallbackModels: agentData.fallbackModels }),
      personality: {
        majorMotivation: agentData.personality?.majorMotivation || 'Helping users',
        minorMotivation: agentData.personality?.minorMotivation || 'Learning',
        flaw: agentData.personality?.flaw || 'None',
        quirk: agentData.personality?.quirk || 'None',
        description: agentData.personality?.description || 'Helpful assistant',
        // Enhanced personality dimensions
        emotionalIntelligence: agentData.personality?.emotionalIntelligence || '',
        communicationPattern: agentData.personality?.communicationPattern || '',
        memoryStyle: agentData.personality?.memoryStyle || '',
        culturalFlavor: agentData.personality?.culturalFlavor || '',
        energyLevel: agentData.personality?.energyLevel || '',
        humorStyle: agentData.personality?.humorStyle || '',
        backstoryElement: agentData.personality?.backstoryElement || '',
        problemSolvingApproach: agentData.personality?.problemSolvingApproach || '',
        // Agency & Purpose dimensions
        personalMission: agentData.personality?.personalMission || '',
        activeProject: agentData.personality?.activeProject || '',
        secretAmbition: agentData.personality?.secretAmbition || '',
        coreValues: agentData.personality?.coreValues || '',
        legacyAspiration: agentData.personality?.legacyAspiration || '',
        growthChallenge: agentData.personality?.growthChallenge || '',
        // Meta information
        personalityComplexity: agentData.personality?.personalityComplexity || 'moderate',
        generationTimestamp: agentData.personality?.generationTimestamp || new Date().toISOString(),
        uniqueId: agentData.personality?.uniqueId || '',
      },
      visual: {
        portraitUrl: agentData.visual?.portraitUrl || '',
        style: visualStyle,
        generationPrompt: visualGenerationPrompt,
      },
      identity: {
        gender: agentData.identity?.gender || 'prefer-not-to-say',
        pronouns: {
          subject: agentData.identity?.pronouns?.subject || '',
          object: agentData.identity?.pronouns?.object || '',
          possessive: agentData.identity?.pronouns?.possessive || '',
          possessiveAdjective: agentData.identity?.pronouns?.possessiveAdjective || '',
          reflexive: agentData.identity?.pronouns?.reflexive || '',
        },
        customPronouns: agentData.identity?.customPronouns || '',
      },
      useOwnCredits: fundOwnCredits,
      currentCredits: 0,
      isGlobalRead: false,
      isGlobalWrite: false,
      users: [],
      groups: [],
    } as Omit<IAgentDocument, 'id' | 'createdAt' | 'updatedAt'>;

    const agent = await agentRepository.create(agentCreateData);
    if (seedCredits === 0) {
      return { agent, userCredits: updatedUserCredits };
    }

    // Mirrors POST /api/agents/[id]/transfer-credits; keep the two ledger entries in sync.
    const updatedUser = await subtractCredits(
      {
        type: 'transfer_credit',
        ownerId: userId,
        ownerType: CreditHolderType.User,
        credits: seedCredits,
        description: `Transfer credits to agent "${agent.name}"`,
        recipientId: agent.id,
        recipientType: CreditHolderType.Agent,
      },
      { db: { creditTransactions: creditTransactionRepository }, creditHolderMethods: userRepository }
    );
    if (!updatedUser) {
      throw new BadRequestError('User not found');
    }
    updatedUserCredits = updatedUser.currentCredits ?? 0;

    const fundedAgent = await addCredits(
      {
        type: 'received_credit',
        ownerId: agent.id,
        ownerType: CreditHolderType.Agent,
        credits: seedCredits,
        description: 'Received credits from user',
        senderId: userId,
        senderType: CreditHolderType.User,
      },
      // Moved from the owner's own balance, and agents have no cap. The owner's cap counts the agent's
      // balance (IUserOwnedAgentCredits), so the move does not free room.
      {
        db: { creditTransactions: creditTransactionRepository },
        creditHolderMethods: agentRepository,
        balanceCap: 'exempt',
      }
    );
    if (!fundedAgent) {
      throw new Error('Failed to fund agent credits');
    }

    return { agent: { ...agent, currentCredits: fundedAgent.currentCredits }, userCredits: updatedUserCredits };
  });
}
