import { BaseStorage, isStoppedBeforeReply } from '@bike4mind/utils';
import { stripToolOutputMarker } from '@bike4mind/utils/artifactParser';
import {
  getLlmByModel,
  getAvailableModels,
  resolveDeprecatedModelId,
  type ApiKeyTable,
  type ICompletionOptions,
} from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import {
  ISessionAgentConfigDocument,
  IChatHistoryItem,
  IAgentDocument,
  ISessionDocument,
  IChatHistoryItemRepository,
  ISessionRepository,
  ISessionAgentConfigRepository,
  IMessage,
  IUserDocument,
  IApiKeyRepository,
  IAdminSettingsRepository,
  ImageModerationIncident,
  IUsageEventRepository,
  IOrganizationRepository,
  IScopedSettingsRepository,
  type ReadOrgModelPolicy,
  isTerminalCreditRefusal,
  getToolSideEffects,
} from '@bike4mind/common';
import { b4mTools, generateTools } from '../llm/tools';
import { meterCompletionBackend, type CompletionMeter } from '../billing/completionMeter';
import { applyOrgToolPolicy } from '../llm/orgToolPolicy';
import {
  isApiKeyModelRequiresSubscriptionError,
  isApiKeyRequiresSubscriptionError,
  isOrgModelNotAllowedError,
} from '../llm/modelAdmission';
import { isAiAccessRefusal } from '../userService/accountState';

/**
 * Tools a scheduled turn never offers: `decide` has no injected runner on this host, and the URL
 * fetchers would request a model-chosen address with no user present to see it.
 */
const PROACTIVE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(['decide', 'web_fetch', 'deep_research']);

/**
 * A scheduled turn runs with nobody to approve a call, so it is offered only tools that declare no
 * side effect beyond the reply itself (`none` / `local` in toolSideEffects.ts).
 */
export const proactiveMessageTools = Object.fromEntries(
  Object.entries(b4mTools).filter(([name]) => {
    if (PROACTIVE_EXCLUDED_TOOLS.has(name)) return false;
    const sideEffects = getToolSideEffects(name);
    return sideEffects === 'none' || sideEffects === 'local';
  })
) as Partial<typeof b4mTools>;

/** `proactiveMessageTools` less the session's `disabledTools`, which a curated surface sets. */
export function proactiveMessageToolsFor(session: Pick<ISessionDocument, 'disabledTools'>): Partial<typeof b4mTools> {
  const disabled = new Set(session.disabledTools ?? []);
  if (disabled.size === 0) return proactiveMessageTools;
  return Object.fromEntries(Object.entries(proactiveMessageTools).filter(([name]) => !disabled.has(name)));
}

interface GenerateAndSendProactiveMessageAdapters {
  config: ISessionAgentConfigDocument;
  agent: IAgentDocument;
  session: ISessionDocument;
  user: IUserDocument;
  getEntitlements: () => Promise<string[]>;
  logger: Logger;
  recentMessages?: IChatHistoryItem[];
  db: {
    quests: IChatHistoryItemRepository;
    sessions: ISessionRepository;
    sessionAgentConfigs: ISessionAgentConfigRepository;
    apiKeys: IApiKeyRepository;
    adminSettings: IAdminSettingsRepository;
    /**
     * Audit-trail repo for images blocked by the image_generation/edit_image tools'
     * moderation gate. Optional - the gate itself is unconditional (constructed
     * inline in the tool); a missing repo only drops the incident audit record.
     */
    imageModerationIncidents?: { record(input: ImageModerationIncident): Promise<unknown> };
    /**
     * Analytics sink + owner lookup so tool-internal operational spend (blog draft, deep
     * research, file edit, notebook gen) is recorded on the proactive-message path too.
     * Optional: recording degrades to a no-op when a caller leaves them unwired.
     */
    usageEvents?: Pick<IUsageEventRepository, 'record'>;
    /**
     * Required: forwarded verbatim into `generateTools`'s `ToolContext['db']`, whose
     * `organizations` field is itself required (#1674 - the data-lake retrieval resolver reads
     * `findMembershipOrgIds` off it).
     */
    organizations: Pick<IOrganizationRepository, 'findById' | 'findMembershipOrgIds' | 'findIdsWithAdminRights'>;
    /**
     * Scoped-settings overlay for org/owner setting rungs (epic #1658 seam, #1955's
     * search_knowledge_base budgets among them). Optional - resolveSearchBudgets falls back to
     * the byte-identical platform path when this is absent, so an omitted overlay degrades
     * gracefully rather than breaking proactive messages, but any org/owner override configured
     * for this caller's scope will silently not apply here until it's wired.
     */
    scopedSettings?: Pick<IScopedSettingsRepository, 'findOverrides'>;
  };
  apiKeyTable: ApiKeyTable;
  /**
   * Storage backends used by tools (e.g., image generation/editing, file operations).
   * These should typically be S3-backed implementations provided by the caller.
   */
  storage: BaseStorage;
  imageGenerateStorage: BaseStorage;
  /**
   * Threaded into `web_search`'s tool config so `/api/search-image` can verify a proactive
   * message's card images the same way an interactive chat's can - see
   * WebSearchToolConfig.imageUrlSigningSecret; the worker passes `signingKey('search-image-url')`
   * from server-utils/src/security/signingKeys.ts. Left unset, every card tile a proactive message
   * emits fails verification and renders "Image unavailable" rather than an insecure fallback.
   */
  imageUrlSigningSecret?: string;
  /** Admits and bills the message's LLM calls to the config owner; refusal throws before any provider call. */
  meter: CompletionMeter;
  /**
   * Policy of the org the meter bills, the same snapshot the meter admits against. Filters the offered
   * tools and governs tool-internal model admission. null = unrestricted.
   */
  orgModelPolicy: ReadOrgModelPolicy;
}

/**
 * Generates and sends a proactive message from an agent to a session
 * Uses LLM to generate dynamic content based on conversation context and agent configuration
 */
export async function generateAndSendProactiveMessage({
  config,
  agent,
  session,
  user,
  getEntitlements,
  logger,
  recentMessages = [],
  db,
  apiKeyTable,
  storage,
  imageGenerateStorage,
  imageUrlSigningSecret,
  meter,
  orgModelPolicy,
}: GenerateAndSendProactiveMessageAdapters): Promise<void> {
  try {
    logger.info(`Generating proactive message for agent ${agent.name} in session ${session.id}`);

    const messages = buildProactiveMessageMessages({
      agent,
      config,
      session,
      recentMessages,
    });

    // Use the session's last used model, or default to Claude Sonnet
    const model = resolveDeprecatedModelId(session.lastUsedModel || 'claude-sonnet-4-6', 'agentProactiveMessaging');

    const models = await getAvailableModels(apiKeyTable);
    const modelInfo = models.find(m => m.id === model);

    const backend = getLlmByModel(apiKeyTable, {
      modelInfo,
      logger,
      endUserId: user.id,
    });

    if (!backend || !modelInfo) {
      throw new Error(`Invalid LLM backend for model: ${model}`);
    }
    const llm = meterCompletionBackend(backend, meter, modelInfo, models);

    const toolDefinitions = generateTools(
      user.id,
      user,
      logger,
      {
        db: {
          apiKeys: db.apiKeys,
          adminSettings: db.adminSettings,
          // Wires the moderation incident audit trail into the image_generation/
          // edit_image tools' ToolContext.db - the block itself is unconditional regardless
          // of this wiring (see moderateToolImage in the tool implementations).
          imageModerationIncidents: db.imageModerationIncidents,
          // Operational-usage recording for tool-internal llm.complete calls (recordToolOperationalUsage).
          usageEvents: db.usageEvents,
          organizations: db.organizations,
          scopedSettings: db.scopedSettings,
          // Owner lookup for edit_image's generated-image keys (resolveOwnedGeneratedImageUrl). Narrow on
          // purpose: the whole repo would enable incrementImageCount for images no quest here holds.
          quests: db.quests,
          sessions: { findAllByIds: db.sessions.findAllByIds.bind(db.sessions) },
        },
        // The agent speaks first, on a schedule - no user request authenticated this turn.
        authOrigin: 'internal',
        getEntitlements,
        // Policy only, no organizationId: a scheduled message must not write lake data into the org.
        governingOrgModelPolicy: orgModelPolicy,
      },
      storage,
      imageGenerateStorage,
      async () => {
        // Proactive messages do not stream status to clients, so this is a no-op
      },
      async () => {},
      async () => {},
      // Unmetered: tool-internal calls record their own operational usage (recordToolOperationalUsage).
      backend,
      { web_search: { imageUrlSigningSecret } },
      model,
      undefined, // imageProcessorLambdaName
      proactiveMessageToolsFor(session), // tools: side-effect-free tools only, see proactiveMessageTools
      undefined, // allowedDirectories
      undefined, // entitlementKeys
      session.id, // sessionId: attribute proactive-message tool spend to its session
      undefined, // codeMinifier - CLI-only (web-tree-sitter); not wired on the proactive path
      models // availableModels: resolve COGS pricing for tool-internal operational calls
    );

    const { tools, stripped } = applyOrgToolPolicy(Object.values(toolDefinitions), orgModelPolicy);
    if (stripped.length > 0) {
      logger.info(`Org tool policy removed ${stripped.join(', ')} from proactive message tools`);
    }

    const completionOptions: Partial<ICompletionOptions> = {
      temperature: 0.7,
      maxTokens: 2048,
    };

    if (tools && tools.length > 0) {
      completionOptions.tools = tools;
    }

    const proactiveMessageContent = await new Promise<string>((resolve, reject) => {
      const messageChunks: string[] = [];

      llm
        .complete(model, messages, completionOptions, async chunks => {
          try {
            for (const chunk of chunks) {
              if (chunk) {
                messageChunks.push(chunk);
              }
            }
            // callback fires multiple times during streaming; resolve only after
            // the Promise completes, not here
          } catch (error) {
            reject(error);
          }
        })
        .then(() => {
          resolve(messageChunks.join(''));
        })
        .catch(reject);
    });

    logger.info(`Generated LLM proactive message for agent ${agent.name} using ${model}`);
    logger.info(`Proactive message content: ${proactiveMessageContent}`);
    if (!proactiveMessageContent) {
      logger.error(`No proactive message content generated for agent ${agent.name}`);
      throw new Error(`No proactive message content generated for agent ${agent.name}`);
    }

    const now = new Date();

    // Agent message with the proactive content as the reply, so it appears the
    // agent initiated the conversation
    const proactiveMessage: Omit<IChatHistoryItem, 'sessionId'> = {
      type: 'message',
      prompt: `[Proactive message from ${agent.name}]`,
      replies: [proactiveMessageContent],
      timestamp: now,
      agentIds: [agent.id],
    };

    await db.quests.create({
      ...proactiveMessage,
      sessionId: session.id,
    });

    const messageTimestamp = now;
    const latestKnownTimestamp =
      session.lastUpdated && session.lastUpdated > messageTimestamp ? new Date() : messageTimestamp;

    await db.sessions.update({
      id: session.id,
      lastUpdated: latestKnownTimestamp,
      updatedAt: new Date(),
    });

    await db.sessionAgentConfigs.updateLastProactiveMessageAt(session.id, agent.id, now);

    logger.info(`Successfully generated and sent proactive message for agent ${agent.name}`);
  } catch (error) {
    // Planned refusals are skipped at warn by the caller (apps/workers/src/queueHandlers/agentProactiveMessage.ts).
    if (
      !isTerminalCreditRefusal(error) &&
      !isAiAccessRefusal(error) &&
      !isOrgModelNotAllowedError(error) &&
      !isApiKeyRequiresSubscriptionError(error) &&
      !isApiKeyModelRequiresSubscriptionError(error)
    ) {
      logger.error(`Failed to generate proactive message for agent ${agent.name}:`, error as Error);
    }
    throw error;
  }
}

/**
 * Builds messages array for LLM to generate a proactive message
 */
export function buildProactiveMessageMessages({
  agent,
  config,
  session,
  recentMessages,
}: {
  agent: IAgentDocument;
  config: ISessionAgentConfigDocument;
  session: ISessionDocument;
  recentMessages: IChatHistoryItem[];
}): IMessage[] {
  const agentSystemPrompt = agent.systemPrompt || '';
  const proactiveSystemPrompt = config.proactiveMessaging.systemPrompt || '';

  // Build system message combining agent's base system prompt and custom proactive prompt
  let systemPrompt = `You are ${agent.name}.`;

  if (agentSystemPrompt) {
    systemPrompt += `\n\n${agentSystemPrompt}`;
  }

  systemPrompt += `\n\nYou are proactively reaching out to the user to continue the conversation or offer assistance.`;

  if (proactiveSystemPrompt) {
    systemPrompt += `\n\nProactive messaging instructions: ${proactiveSystemPrompt}`;
  } else {
    systemPrompt += `\n\nBe helpful, friendly, and concise. Reference the recent conversation if applicable.`;
  }

  const messages: IMessage[] = [
    {
      role: 'system',
      content: systemPrompt,
    },
  ];

  // Add recent conversation context
  if (recentMessages.length > 0) {
    // Add up to last 5 messages for context
    const contextMessages = recentMessages.slice(-5);

    for (const msg of contextMessages) {
      if (isStoppedBeforeReply(msg)) continue;
      if (msg.prompt) {
        messages.push({
          role: 'user',
          content: msg.prompt,
        });
      }
      if ((msg.replies || []).length > 0) {
        messages.push({
          role: 'assistant',
          content: stripToolOutputMarker((msg.replies || []).join('\n\n')),
        });
      }
    }

    messages.push({
      role: 'user',
      content:
        'Based on our conversation, please send me a proactive message to continue our discussion or offer assistance.',
    });
  } else {
    // First message - introduce yourself
    messages.push({
      role: 'user',
      content: 'Please introduce yourself and offer your assistance to the user.',
    });
  }

  return messages;
}
