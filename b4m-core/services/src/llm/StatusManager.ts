import {
  type LiveToolStep,
  type LiveTurnProgress,
  IChatHistoryItemDocument,
  PartialExcept,
  StreamedChatCompletionAction,
  StreamedRapidReplyAction,
  CHAT_MESSAGE_WITHHELD_FIELDS,
  type IMessageDataToClient,
  type ITurnDelivery,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import type { FrameDelivery } from '@bike4mind/utils';
import { WS_MAX_FRAME_BYTES } from '@bike4mind/utils/ws/deliveryFailure';
import { z } from 'zod';
import throttle from 'lodash/throttle.js';
import { emitStreamingCount } from './streamingMetrics';

export const CHAT_FRAME_NOT_DELIVERED_METRIC = 'ChatFrameNotDelivered';
/** Warn while a growing reply can still be delivered, not only once it no longer can. */
const NEAR_LIMIT_FRAME_BYTES = WS_MAX_FRAME_BYTES * 0.9;

interface StatusUpdateOptions {
  /** If true, the status message will not be sent to the client. */
  silent?: boolean;
  /** Skip throttling for immediate updates (like errors or completion) */
  immediate?: boolean;
  statusAt?: Date;
  skipPayloadOptimization?: boolean;
}

/**
 * The one ClientMessageSender method the turn's frame paths call; lets a host inject its own sink,
 * which may not know what became of a frame.
 */
export type ClientFrameSender = {
  sendToClient(userId: string, endpoint: string, action: IMessageDataToClient): Promise<FrameDelivery | void>;
};

export class StatusManager {
  private clientMessageSender: ClientFrameSender;
  private logger: Logger;
  private wsHttpsUrl: string;
  private userId: string;

  // Throttled function for non-critical updates
  private throttledSend: ReturnType<typeof throttle>;
  private liveToolSteps: (() => LiveToolStep[]) | null = null;
  private turnProgress: (() => LiveTurnProgress) | null = null;

  // Track last sent payload to avoid redundant updates
  private lastSentPayload: string | null = null;

  /** The quest whose prompt a socket already took. Clients keep it, so later frames leave it out. */
  private promptSentFor: string | null = null;

  private readonly delivery = { frames: 0, noConnectionFrames: 0, failedFrames: 0, maxFrameBytes: 0 };
  private lastDeliveredAt?: number;
  /** Conditions already reported this turn, so a long stream reports each once. */
  private readonly reported = new Set<string>();

  constructor(clientMessageSender: ClientFrameSender, logger: Logger, wsHttpsUrl: string, userId: string) {
    this.clientMessageSender = clientMessageSender;
    this.logger = logger;
    this.wsHttpsUrl = wsHttpsUrl;
    this.userId = userId;

    // PERFORMANCE FIX: Use very aggressive throttling for streaming to prevent AWS throttling
    const throttleInterval = process.env.NODE_ENV === 'development' ? 5 : 50;
    this.logger.info(`🚀 [StatusManager] Using ${throttleInterval}ms throttling for ${process.env.NODE_ENV} mode`);

    this.throttledSend = throttle((quest: IChatHistoryItemDocument, status: string | null) => {
      return this.doSendStatusUpdate(quest, status);
    }, throttleInterval);
  }

  /** Where streaming frames read the turn's tool steps from (LiveToolSteps.toFrame). */
  public setLiveToolSteps(read: () => LiveToolStep[]): void {
    this.liveToolSteps = read;
  }

  /** Where running frames read what the turn is doing (LiveTurnProgressReporter.toFrame). */
  public setTurnProgress(read: () => LiveTurnProgress): void {
    this.turnProgress = read;
  }

  public async sendStatusUpdate(
    quest: PartialExcept<IChatHistoryItemDocument, 'id' | 'sessionId'>,
    status: string | null,
    options: StatusUpdateOptions = {}
  ): Promise<void> {
    const { silent = false, statusAt, skipPayloadOptimization } = options;
    if (!quest) return;
    if (status) {
      if (quest.promptMeta?.statusLog) {
        quest.promptMeta.statusLog.push({
          status,
          timestamp: statusAt ?? new Date(),
        });
      }
    }
    // If silent only capture status log without sending to the client
    if (silent) return;

    return this.doSendStatusUpdate(quest, status, skipPayloadOptimization);
  }

  private async doSendStatusUpdate(
    quest: PartialExcept<IChatHistoryItemDocument, 'id' | 'sessionId'>,
    status: string | null,
    skipPayloadOptimization?: boolean
  ): Promise<void> {
    try {
      // Create optimized payload with minimal data
      const payload = this.createOptimizedPayload(quest, status, skipPayloadOptimization);

      // Skip sending if payload is identical to last sent (avoid redundant WebSocket traffic)
      const payloadString = JSON.stringify(payload);
      if (payloadString === this.lastSentPayload) {
        return;
      }
      this.lastSentPayload = payloadString;
      const questId = String(quest.id);
      const bytes = Buffer.byteLength(payloadString);
      this.checkFrameSize(questId, bytes);

      // PERFORMANCE FIX: Add retry logic for AWS Lambda container issues
      let retryCount = 0;
      const maxRetries = 2;

      while (retryCount <= maxRetries) {
        try {
          const result = await this.clientMessageSender.sendToClient(this.userId, this.wsHttpsUrl, payload);
          this.recordDelivery(questId, bytes, result);
          if (payload.quest?.prompt && (!result || result.delivered > 0)) this.promptSentFor = questId;
          break; // Success, exit retry loop
        } catch (error) {
          retryCount++;
          if (retryCount > maxRetries) {
            this.recordDelivery(questId, bytes, { connections: 1, delivered: 0, failures: ['other'] });
            throw error; // Re-throw after max retries
          }

          // Log retry attempt
          this.logger.warn(`⚠️ WebSocket send attempt ${retryCount} failed, retrying: ${error}`);

          // Brief delay before retry to handle AWS Lambda container issues
          await new Promise(resolve => setTimeout(resolve, 10 * retryCount));
        }
      }
    } catch (error) {
      this.logger.error('Error sending status update after retries:', error);
      // Don't throw - we want to continue processing even if status updates fail
    }
  }

  /** This turn's frame counts so far, with times relative to `startedAt`. */
  public deliverySnapshot(startedAt: number): ITurnDelivery {
    return {
      ...this.delivery,
      ...(this.lastDeliveredAt !== undefined ? { lastDeliveredMs: this.lastDeliveredAt - startedAt } : {}),
    };
  }

  private once(condition: string): boolean {
    if (this.reported.has(condition)) return false;
    this.reported.add(condition);
    return true;
  }

  private checkFrameSize(questId: string, frameBytes: number): void {
    this.delivery.maxFrameBytes = Math.max(this.delivery.maxFrameBytes, frameBytes);
    if (frameBytes < NEAR_LIMIT_FRAME_BYTES) return;
    const overLimit = frameBytes > WS_MAX_FRAME_BYTES;
    if (!this.once(overLimit ? 'over_limit' : 'near_limit')) return;
    this.logger.warn(`[WebSocket] Chat frame ${overLimit ? 'over' : 'near'} the size limit`, {
      questId,
      frameBytes,
      limitBytes: WS_MAX_FRAME_BYTES,
    });
  }

  private recordDelivery(questId: string, frameBytes: number, result: FrameDelivery | void): void {
    this.delivery.frames += 1;
    if (!result) return;
    if (result.delivered > 0) this.lastDeliveredAt = Date.now();
    const failures = result.failures.filter(reason => reason !== 'gone');
    if (failures.length === 0) {
      if (result.delivered === 0) this.delivery.noConnectionFrames += 1;
      return;
    }
    this.delivery.failedFrames += 1;
    for (const reason of new Set(failures)) {
      if (!this.once(`failed:${reason}`)) continue;
      this.logger.warn('[WebSocket] Chat frame not delivered', { questId, reason, frameBytes });
      emitStreamingCount(CHAT_FRAME_NOT_DELIVERED_METRIC, { Reason: reason }, this.logger);
    }
  }

  private createOptimizedPayload(
    quest: PartialExcept<IChatHistoryItemDocument, 'id' | 'sessionId'>,
    status: string | null,
    skipPayloadOptimization?: boolean
  ): z.infer<typeof StreamedChatCompletionAction> {
    // Defensive validation before creating payload
    if (!quest || typeof quest !== 'object') {
      this.logger.error('Invalid quest object provided to createOptimizedPayload');
      throw new Error('Invalid quest object');
    }

    // Ensure required fields exist with fallbacks
    const questId = quest.id || 'unknown-quest-id';
    const sessionId = quest.sessionId || 'unknown-session';

    // Log if we're using fallbacks
    if (!quest.id || !quest.sessionId) {
      this.logger.warn('Quest missing required fields, using fallbacks:', {
        hasId: !!quest.id,
        hasSessionId: !!quest.sessionId,
        questId,
        sessionId,
      });
    }

    // A settled frame leaves them out: the client merges promptMeta over its stored copy, and slim
    // steps there would hide the results the stored ones carry.
    const isRunning = !quest.status || quest.status === 'running';
    const toolSteps = isRunning ? (this.liveToolSteps?.() ?? []) : [];

    // Create minimal payload - only send essential fields to reduce WebSocket traffic
    const questPayload: Partial<IChatHistoryItemDocument> = skipPayloadOptimization
      ? quest
      : {
          id: questId,
          sessionId: sessionId,
          reply: quest.reply ?? null,
          replies: Array.isArray(quest.replies) ? quest.replies : [],
          creditsUsed: quest.creditsUsed ?? 0,
          type: quest.type || 'message',
          status: quest.status || 'running',
          questMasterPlanId: quest.questMasterPlanId ?? undefined,
          prompt: quest.prompt ?? '',
          updatedAt: quest.updatedAt ?? new Date(),
          ...(quest.deepResearchState
            ? {
                deepResearchState: {
                  ...quest.deepResearchState,
                  findings: [], // Remove findings from payload as this is huge and not needed
                },
              }
            : {}),
          // Include Research Mode results if present
          ...(quest.researchModeResults ? { researchModeResults: quest.researchModeResults } : {}),
          // Include fallback info if present (for backend fallback mechanism)
          ...(quest.fallbackInfo ? { fallbackInfo: quest.fallbackInfo } : {}),
          // Live, so a retried reply shows its turn ID and retry footnote without a reload
          ...(quest.turnTiming ? { turnTiming: quest.turnTiming } : {}),
          images: quest.images ?? [],
          ...(quest.videoJobIds?.length ? { videoJobIds: quest.videoJobIds } : {}),
          ...(quest.generationJobs?.length ? { generationJobs: quest.generationJobs } : {}),
          // Include pendingAction for MCP button confirmation flow
          ...(quest.pendingAction ? { pendingAction: quest.pendingAction } : {}),
          // Include uiSideEffects so the client can dispatch them when streaming completes
          ...(quest.uiSideEffects?.length ? { uiSideEffects: quest.uiSideEffects } : {}),
          // Include promptMeta when citables or artifacts are present so source chips and
          // tool-generated content (chess boards, etc.) render during streaming. An explicitly empty
          // `citables` is sent too: forced retrieval publishes chips before the input budget runs, so
          // a later frame carrying `citables: []` is what clears them once the budget drops the
          // passages - leaving the field out would instead let the client keep the stale chips.
          ...(quest.promptMeta?.citables || quest.promptMeta?.artifacts?.length || toolSteps.length
            ? {
                promptMeta: {
                  ...(quest.promptMeta?.citables ? { citables: quest.promptMeta.citables } : {}),
                  ...(quest.promptMeta?.artifacts?.length ? { artifacts: quest.promptMeta.artifacts } : {}),
                  ...(toolSteps.length ? { functionCalls: toolSteps } : {}),
                },
              }
            : {}),
        };

    // Validate the payload has required fields
    if (!questPayload.id || !questPayload.sessionId) {
      this.logger.updateMetadata({ questPayload });
      // Don't throw here - we've already added fallbacks above
      // Just log the issue for monitoring
      this.logger.error('Quest payload validation failed but continuing with fallback values');
    }

    // New quests can still carry select:false fields in memory. The full-payload
    // completion/recovery path must enforce the same boundary as REST and subscriptions.
    const publicQuestPayload = { ...questPayload };
    // Record view: a withheld field may be retired from the typed payload yet still stored on old quests.
    for (const field of CHAT_MESSAGE_WITHHELD_FIELDS) delete (publicQuestPayload as Record<string, unknown>)[field];

    // promptMeta holds a second copy of the prompt once the turn has recorded its request.
    if (publicQuestPayload.promptMeta?.prompt) {
      const { prompt: _prompt, ...promptMeta } = publicQuestPayload.promptMeta;
      publicQuestPayload.promptMeta = promptMeta;
    }
    if (this.promptSentFor === String(questId)) delete publicQuestPayload.prompt;

    return {
      action: 'streamed_chat_completion',
      quest: publicQuestPayload,
      statusMessage: status ?? '',
      ...(isRunning && this.turnProgress ? { turnProgress: this.turnProgress() } : {}),
    };
  }

  /**
   * Force flush any pending throttled updates
   */
  public flush(): void {
    this.throttledSend.flush();
  }

  /**
   * Cancel any pending throttled updates
   */
  public cancel(): void {
    this.throttledSend.cancel();
  }

  /**
   * Send Research Mode streaming update
   */
  public async sendResearchModeUpdate(
    quest: IChatHistoryItemDocument,
    researchData: {
      configurationId: string;
      streamedTexts: string[];
      completionInfo?: { inputTokens: number; outputTokens: number };
    }
  ): Promise<void> {
    try {
      const payload = {
        action: 'streamed_chat_completion' as const,
        quest: {
          id: quest.id,
          sessionId: quest.sessionId,
          type: 'message' as const,
          status: 'running' as const,
          replies: [],
          creditsUsed: 0,
          updatedAt: new Date(),
        },
        statusMessage: `Research Mode: ${researchData.configurationId}`,
        researchMode: {
          configurationId: researchData.configurationId,
          streamedTexts: researchData.streamedTexts,
          completionInfo: researchData.completionInfo,
        },
      };

      await this.clientMessageSender.sendToClient(this.userId, this.wsHttpsUrl, payload);
    } catch (error) {
      this.logger.error('Error sending Research Mode update:', error);
      // Don't throw - continue processing even if updates fail
    }
  }

  /**
   * Send Rapid Reply streaming update
   */
  public async sendRapidReplyUpdate(
    questId: string,
    sessionId: string,
    rapidReplyData: {
      content: string;
      status: 'streaming' | 'completed' | 'replaced';
      ttfvt?: number;
      modelId: string;
      mappingId: string;
    },
    statusMessage?: string | null
  ): Promise<void> {
    try {
      const payload: z.infer<typeof StreamedRapidReplyAction> = {
        action: 'streamed_rapid_reply',
        questId,
        sessionId,
        rapidReply: rapidReplyData,
        statusMessage: statusMessage ?? null,
      };

      await this.clientMessageSender.sendToClient(this.userId, this.wsHttpsUrl, payload);
    } catch (error) {
      this.logger.error('Error sending Rapid Reply update:', error);
      // Don't throw - continue processing even if updates fail
    }
  }
}
