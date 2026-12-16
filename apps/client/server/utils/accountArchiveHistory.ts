import {
  agentExecutionRepository,
  CodeAgentEvent,
  CreditLot,
  CreditTransaction,
  ToolExecutionLog,
  UsageEvent,
  UserApiKeyAuditLog,
  UserAuthAuditLogModel,
} from '@bike4mind/database';
import { accountArchiveHistoryService } from '@bike4mind/services';
import { CreditHolderType } from '@bike4mind/common';

// The projections are built at runtime, so each read declares its rows as plain records.
type HistoryRow = Record<string, unknown>;

const projection = (owner: string, names: readonly string[]) =>
  Object.fromEntries([['_id', 0], [owner, 1], ...names.map(name => [name, 1])]);

export async function collectAccountHistoryFromDatabase(userId: string) {
  const { collectAccountHistory } = accountArchiveHistoryService;
  return collectAccountHistory(userId, {
    toolExecutions: async id =>
      ToolExecutionLog.find({ userId: id })
        .select(projection('userId', ['toolName', 'timestamp', 'success', 'executionTimeMs']))
        .sort({ timestamp: -1 })
        .lean<HistoryRow[]>(),
    agentExecutions: async id => {
      const rows = await agentExecutionRepository.find(
        { userId: id },
        {
          ...projection('userId', ['status', 'model', 'totalCreditsUsed', 'startedAt', 'completedAt', 'createdAt']),
          sort: { createdAt: -1 },
        }
      );
      return rows.map(row => Object.fromEntries(Object.entries(row)));
    },
    codeAgentEvents: async id =>
      CodeAgentEvent.find({ userId: id })
        .select(projection('userId', ['type', 'status', 'role', 'occurredAt', 'isError', 'allow', 'resolvedBy']))
        .sort({ occurredAt: -1 })
        .lean<HistoryRow[]>(),
    creditTransactions: async id =>
      CreditTransaction.find({ ownerId: id, ownerType: CreditHolderType.User })
        .select(
          projection('ownerId', [
            'ownerType',
            'type',
            'credits',
            'amount',
            'status',
            'model',
            'inputTokens',
            'outputTokens',
            'source',
            'createdAt',
          ])
        )
        .sort({ createdAt: -1 })
        .lean<HistoryRow[]>(),
    creditLots: async id =>
      CreditLot.find({ ownerId: id, ownerType: CreditHolderType.User })
        .select(
          projection('ownerId', [
            'ownerType',
            'source',
            'amount',
            'consumedAssigned',
            'expiresAt',
            'settledAt',
            'createdAt',
          ])
        )
        .sort({ createdAt: -1 })
        .lean<HistoryRow[]>(),
    usageEvents: async id =>
      UsageEvent.find({ ownerId: id, ownerType: CreditHolderType.User, userId: id })
        .select(
          projection('ownerId', [
            'ownerType',
            'userId',
            'feature',
            'provider',
            'model',
            'inputTokens',
            'outputTokens',
            'costUsd',
            'creditsCharged',
            'status',
            'createdAt',
          ])
        )
        .sort({ createdAt: -1 })
        .lean<HistoryRow[]>(),
    authAudit: async id =>
      UserAuthAuditLogModel.find({ userId: id })
        .select(projection('userId', ['event', 'strategy', 'createdAt']))
        .sort({ createdAt: -1 })
        .lean<HistoryRow[]>(),
    apiKeyAudit: async id =>
      UserApiKeyAuditLog.find({ actorUserId: id })
        .select(projection('actorUserId', ['action', 'createdAt']))
        .sort({ createdAt: -1 })
        .lean<HistoryRow[]>(),
  });
}
