import { GoneException } from '@aws-sdk/client-apigatewaymanagementapi';
import { IConnection, type IMessageDataToClient, loadsOmittedContent, receivesUserFanout } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { classifyFrameFailure, frameBytes, type FrameDelivery, type FrameFailureReason } from './deliveryFailure';
import { fitFrame } from './fitFrame';
import { sendToConnection } from './utils';

export class ClientMessageSender {
  // Cache connections to avoid a database query on every send.
  private connectionCache = new Map<string, { connections: IConnection[]; timestamp: number }>();
  private readonly CACHE_TTL = 30000; // 30 seconds
  private readonly MAX_CACHE_ENTRIES = 1000; // Bound cache size to prevent memory leaks
  // One warning per message and reason: a streaming reply that fails would otherwise warn on every frame.
  private readonly warnedFailures = new Set<string>();
  /** The prompt each connection already took, by connection and quest, until the turn ends. */
  private readonly deliveredPrompts = new Map<string, string>();

  constructor(
    private db: {
      connections: {
        findByUserId(userId: string): Promise<IConnection[]>;
        deleteByConnectionId(connectionId: string): Promise<void>;
      };
    },
    private logger: Logger
  ) {}

  private async getConnections(userId: string): Promise<IConnection[]> {
    const now = Date.now();
    const cached = this.connectionCache.get(userId);

    if (cached && now - cached.timestamp < this.CACHE_TTL) {
      return cached.connections;
    }

    // Drop the expired entry.
    if (cached) {
      this.connectionCache.delete(userId);
    }

    // Occasional cleanup (1% chance).
    if (Math.random() < 0.01) {
      this.cleanupExpiredEntries();
    }

    const connections = await this.db.connections.findByUserId(userId);
    this.connectionCache.set(userId, { connections, timestamp: now });

    return connections;
  }

  private invalidateConnectionCache(userId: string, connectionId: string): void {
    const cached = this.connectionCache.get(userId);
    if (cached) {
      // Remove the failed connection from cache
      cached.connections = cached.connections.filter(conn => conn.connectionId !== connectionId);
      // If no connections left, remove the cache entry
      if (cached.connections.length === 0) {
        this.connectionCache.delete(userId);
      }
    }
  }

  private cleanupExpiredEntries(): void {
    const now = Date.now();
    for (const [userId, entry] of Array.from(this.connectionCache.entries())) {
      if (now - entry.timestamp > this.CACHE_TTL) {
        this.connectionCache.delete(userId);
      }
    }

    // Emergency cleanup if still too large
    if (this.connectionCache.size > this.MAX_CACHE_ENTRIES) {
      const entries = Array.from(this.connectionCache.entries());
      entries.sort(([, a], [, b]) => a.timestamp - b.timestamp);
      const toDelete = entries.slice(0, this.connectionCache.size - this.MAX_CACHE_ENTRIES);
      toDelete.forEach(([userId]) => this.connectionCache.delete(userId));
    }
  }

  private reportFailure(action: IMessageDataToClient, connectionId: string, reason: FrameFailureReason): void {
    const questId = action.action === 'streamed_chat_completion' ? action.quest?.id : undefined;
    const key = `${questId ?? action.action}:${reason}`;
    if (this.warnedFailures.has(key)) return;
    if (this.warnedFailures.size >= this.MAX_CACHE_ENTRIES) this.warnedFailures.clear();
    this.warnedFailures.add(key);
    this.logger.warn('[WebSocket] Frame not delivered; repeats for this message are logged at info', {
      reason,
      action: action.action,
      questId,
      connectionId,
      frameBytes: frameBytes(action),
    });
  }

  private async sendFitted(connection: IConnection, endpoint: string, message: IMessageDataToClient): Promise<void> {
    const quest = message.action === 'streamed_chat_completion' ? message.quest : undefined;
    const key = `${connection.connectionId}:${quest?.id}`;
    const hasPrompt = !!quest?.prompt && this.deliveredPrompts.get(key) === quest.prompt;
    const frame = fitFrame(message, { hasPrompt, loadsOmittedContent: loadsOmittedContent(connection) });

    await sendToConnection(connection.connectionId, endpoint, frame);

    if (quest?.status === 'done' || quest?.status === 'stopped') {
      this.deliveredPrompts.delete(key);
    } else if (frame.action === 'streamed_chat_completion' && frame.quest?.prompt) {
      if (this.deliveredPrompts.size >= this.MAX_CACHE_ENTRIES) this.deliveredPrompts.clear();
      this.deliveredPrompts.set(key, frame.quest.prompt);
    }
  }

  async sendToClient(userId: string, endpoint: string, action: IMessageDataToClient): Promise<FrameDelivery> {
    const connections = (await this.getConnections(userId)).filter(receivesUserFanout);

    const sendResults = await Promise.allSettled(
      connections.map(connection => this.sendFitted(connection, endpoint, action))
    );

    const failures = sendResults.flatMap(result =>
      result.status === 'rejected' ? [classifyFrameFailure(result.reason)] : []
    );

    await Promise.allSettled(
      sendResults.map((result, index) => {
        if (result.status === 'rejected') {
          const connection = connections[index];
          this.logger.info(`Failed to send message to connection ${connection.connectionId}: ${result.reason.message}`);
          // Only a gone socket is stale. A transient or payload error must not delete a live
          // connection's row: the row is what keeps its subscriptions alive.
          if (!(result.reason instanceof GoneException)) {
            this.reportFailure(action, connection.connectionId, classifyFrameFailure(result.reason));
            return undefined;
          }
          this.logger.log(`Deleting connection ${connection.connectionId}`);

          // Drop the failed connection from the cache.
          this.invalidateConnectionCache(userId, connection.connectionId);

          return this.db.connections.deleteByConnectionId(connection.connectionId);
        }
      })
    );

    return { connections: connections.length, delivered: connections.length - failures.length, failures };
  }

  // For other parts of the system to invalidate cache
  public invalidateUserConnections(userId: string): void {
    this.connectionCache.delete(userId);
  }
}
