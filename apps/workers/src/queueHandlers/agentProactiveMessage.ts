import { z } from 'zod';
import { getUserEntitlements } from '@bike4mind/server-utils/entitlements/index';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import {
  sessionAgentConfigRepository,
  sessionRepository,
  agentRepository,
  questRepository,
  userRepository,
  apiKeyRepository,
  adminSettingsRepository,
  usageEventRepository,
  organizationRepository,
  scopedSettingsRepository,
  Connection,
} from '@bike4mind/database';
import { ClientMessageSender, getSettingsByNames } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import { Resource } from 'sst';
import { signingKey } from '@bike4mind/server-utils/security/signingKeys';
import { apiKeyService } from '@bike4mind/services';
import { isTerminalCreditRefusal, readOrgModelPolicy, resolveScheduledWorkPayer } from '@bike4mind/common';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import {
  isApiKeyModelRequiresSubscriptionError,
  isApiKeyRequiresSubscriptionError,
  isOrgModelNotAllowedError,
} from '@bike4mind/services/llm/modelAdmission';
import { createCompletionMeter } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import * as agentProactiveMessagingService from '@bike4mind/services/agentProactiveMessagingService';
import { getFilesStorage, getGeneratedImageStorage } from '@bike4mind/server-utils/utils/storage/index';
import { canAccessSession } from '@bike4mind/server-utils/utils/sessionAccess';
import { imageModerationIncidents } from '@bike4mind/server-utils/moderation/imageModerationIncidents';
import {
  publishPushNotification,
  sessionDeepLink,
  truncateForPush,
} from '@bike4mind/server-utils/utils/pushNotifications';

const agentProactiveMessageQueuePayload = z.object({
  sessionAgentConfigId: z.string(),
  /** Set when an API key triggered the message; absent from the cron and from browser triggers. */
  viaApiKey: z.boolean().optional(),
  adminRoleWithheld: z.boolean().optional(),
  /** The account selected by the member who triggered it (null = personal); absent bills the account stored on the config. */
  billingOrganizationId: z.string().nullable().optional(),
});

/**
 * Processes a proactive message task from the queue
 */
async function processAgentProactiveMessage(
  payload: z.infer<typeof agentProactiveMessageQueuePayload>,
  logger: Logger
): Promise<void> {
  try {
    logger.info(`Processing proactive message for config ${payload.sessionAgentConfigId}`);

    const config = await sessionAgentConfigRepository.findById(payload.sessionAgentConfigId);

    if (!config || !config.proactiveMessaging.enabled) {
      logger.info(`Proactive messaging disabled or config not found, skipping`);
      return;
    }

    const session = await sessionRepository.findById(config.sessionId);
    if (!session || session.deletedAt) {
      logger.error(`Session ${config.sessionId} not found or deleted`);
      return;
    }

    const agentIds = await sessionRepository.getAttachedAgents(config.sessionId);
    if (!agentIds.includes(config.agentId)) {
      logger.info(`Agent ${config.agentId} no longer attached to session, skipping`);
      return;
    }

    const user = await userRepository.findById(config.userId);
    if (!user) {
      logger.error(`User ${config.userId} not found`);
      return;
    }

    // Revalidate config.userId's access immediately before resolving keys/executing: PUT
    // re-stamps this config's userId to whoever last edited it (config.ts), so a queued job can
    // race with the owner revoking that editor's session-write or agent-share grant. Without this
    // check a revoked collaborator's keys and tool access would keep executing on schedule -
    // this is the enforcement point since the job may already be queued when access is revoked.
    if (!canAccessSession(session, config.userId, 'write', user.groups ?? [])) {
      logger.info(`User ${config.userId} no longer has write access to session ${config.sessionId}, skipping`);
      return;
    }

    const agent = await agentRepository.shareable.findAccessibleById(user, config.agentId);
    if (!agent) {
      logger.info(`User ${config.userId} no longer has access to agent ${config.agentId}, skipping`);
      return;
    }

    // The meter bills this org, so that org's model policy governs the message. Read once so the
    // meter's admission and the tools see the same snapshot; a missing org doc is unrestricted.
    let billingOrgId = payload.billingOrganizationId;
    if (billingOrgId === undefined) {
      const payer = resolveScheduledWorkPayer(
        config,
        user,
        await organizationRepository.findMembershipOrgIds(config.userId)
      );
      if (payer.status === 'owner_left') {
        await sessionAgentConfigRepository.pauseProactiveMessaging(config.id);
        logger.info(`Paused messages: user ${config.userId} left the organization this config was set up with`);
        return;
      }
      billingOrgId = payer.organizationId;
    }
    const billingOrg = billingOrgId ? await organizationRepository.findById(billingOrgId) : null;
    const orgModelPolicy = readOrgModelPolicy(billingOrg?.modelPolicy);

    const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(config.userId, {
      db: {
        apiKeys: apiKeyRepository,
        adminSettings: adminSettingsRepository,
      },
      getSettingsByNames,
    });

    const clientMessageSender = new ClientMessageSender(
      {
        connections: {
          findByUserId: (userId: string) => Connection.find({ userId }),
          deleteByConnectionId: async (connectionId: string) => {
            await Connection.deleteOne({ connectionId });
          },
        },
      },
      logger
    );

    const recentMessages = await questRepository.getMostRecentChatHistory(config.sessionId, 10);
    const viaApiKey = Boolean(payload.viaApiKey || config.savedViaApiKey);
    // Both authoring and triggering must preserve the admin scope for the feature exemption to apply.
    const featureAdminRoleWithheld =
      (payload.viaApiKey === true && payload.adminRoleWithheld !== false) ||
      (config.savedViaApiKey === true && config.adminRoleWithheld !== false);

    try {
      await agentProactiveMessagingService.generateAndSendProactiveMessage({
        config,
        agent,
        session,
        user,
        getEntitlements: () => getUserEntitlements(user),
        logger,
        recentMessages: recentMessages.reverse(), // Reverse to get chronological order
        db: {
          quests: questRepository,
          sessions: sessionRepository,
          sessionAgentConfigs: sessionAgentConfigRepository,
          apiKeys: apiKeyRepository,
          adminSettings: adminSettingsRepository,
          // Audit trail for images blocked by the image_generation/edit_image tools'
          // moderation gate. The gate itself is unconditional (constructed
          // inline in the tool) - this only wires the incident record, not the block.
          imageModerationIncidents,
          // Record tool-internal operational llm.complete spend (blog draft, deep research,
          // file edit, notebook gen) that runs inside a proactive message.
          usageEvents: usageEventRepository,
          organizations: organizationRepository,
          scopedSettings: scopedSettingsRepository,
        },
        apiKeyTable,
        storage: getFilesStorage(),
        imageGenerateStorage: getGeneratedImageStorage(),
        imageUrlSigningSecret: signingKey('search-image-url'),
        meter: createCompletionMeter(user, logger, 'proactive agent messages', {
          sessionId: config.sessionId,
          organizationId: billingOrgId ?? null,
          orgModelPolicy,
          viaApiKey,
          featureAdminRoleWithheld,
        }),
        orgModelPolicy,
      });
    } catch (err) {
      // Refused before any provider call; retrying cannot help until the owner adds credits, the daily cap
      // resets, an admin restores the account's AI access, the org allows the model again, or the plan, the
      // feature's rule or the API block list admits the call.
      if (
        !isTerminalCreditRefusal(err) &&
        !isAiAccessRefusal(err) &&
        !isOrgModelNotAllowedError(err) &&
        !isApiKeyRequiresSubscriptionError(err) &&
        !isApiKeyModelRequiresSubscriptionError(err)
      )
        throw err;
      logger.warn(`Skipping proactive message for agent ${config.agentId}: ${(err as Error).message}`);
      return;
    }

    await clientMessageSender.sendToClient(config.userId, Resource.websocket.managementEndpoint, {
      action: 'invalidate_query',
      queryKey: ['chat-history', config.sessionId],
    });

    await clientMessageSender.sendToClient(config.userId, Resource.websocket.managementEndpoint, {
      action: 'invalidate_query',
      queryKey: ['recent-proactive-messages'],
    });

    // Scheduled and unprompted, so it is pushed whether or not the user is connected.
    const sessionName = session.name?.trim();
    await publishPushNotification(
      {
        userId: config.userId,
        category: 'agent_message',
        title: agent.name ? truncateForPush(agent.name, 60) : 'New message',
        body: sessionName
          ? `New message in "${truncateForPush(sessionName, 60)}".`
          : 'Your agent sent you a new message.',
        deepLink: sessionDeepLink(config.sessionId),
        // The body names only the session, so a later message replaces an earlier one rather than stacking.
        collapseId: `agent-message:${config.sessionId}:${config.agentId}`,
        sessionId: config.sessionId,
      },
      logger
    );

    logger.info(`Successfully processed proactive message for agent ${config.agentId}`);
  } catch (error) {
    logger.error('Error processing proactive message:', error as Error);
    throw error;
  }
}

/**
 * Queue handler for agent proactive messages; processes tasks asynchronously.
 */
export const dispatch = dispatchWithLogger(async (event, _context, logger) => {
  const body = event.Records[0].body;
  const payload = agentProactiveMessageQueuePayload.parse(JSON.parse(body));

  logger.info(
    `🤖 [AGENT_PROACTIVE_MESSAGE_QUEUE] Processing proactive message for config ${payload.sessionAgentConfigId}`
  );

  await processAgentProactiveMessage(payload, logger);

  logger.info(
    `✅ [AGENT_PROACTIVE_MESSAGE_QUEUE] Completed proactive message for config ${payload.sessionAgentConfigId}`
  );
});
