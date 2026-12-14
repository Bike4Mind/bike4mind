import '../../../registerMongoosePlugins';
import type { McpConnectionOwnerType } from '@bike4mind/common';
import mongoose, { Document, Model, model, Schema } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

/** Entity types for integration audit logging; one const feeds both the TS type and the schema enum. */
export const INTEGRATION_AUDIT_ENTITY_TYPES = [
  'oauth',
  'webhook',
  'mcp_tool',
  'token_refresh',
  'mcp_connection',
] as const;

export type IntegrationAuditEntityType = (typeof INTEGRATION_AUDIT_ENTITY_TYPES)[number];

/** Integration names core writes audit rows for. An overlay adds its own via registerIntegrationAuditNames. */
export const CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES = [
  'github',
  'atlassian',
  'slack',
  'linear',
  'notion',
  'custom_mcp',
] as const;

export type CoreIntegrationAuditIntegrationName = (typeof CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES)[number];

// `string & {}` keeps completion for the core names while admitting runtime-registered ones.
export type IntegrationAuditIntegrationName = CoreIntegrationAuditIntegrationName | (string & {});

const INTEGRATION_AUDIT_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

const contributedIntegrationAuditNames = new Set<string>();

export function isIntegrationAuditName(value: unknown): value is IntegrationAuditIntegrationName {
  return (
    typeof value === 'string' &&
    ((CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES as readonly string[]).includes(value) ||
      contributedIntegrationAuditNames.has(value))
  );
}

/**
 * Adds names the schema accepts on write. Each must match INTEGRATION_AUDIT_NAME_RE; anything else
 * is counted in `invalid` and skipped. `added` lists only names not already accepted.
 */
export function registerIntegrationAuditNames(names: readonly unknown[]): { invalid: number; added: string[] } {
  let invalid = 0;
  const added: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !INTEGRATION_AUDIT_NAME_RE.test(name)) {
      invalid++;
      continue;
    }
    if (isIntegrationAuditName(name)) continue;
    contributedIntegrationAuditNames.add(name);
    added.push(name);
  }
  return { invalid, added };
}

export function listIntegrationAuditNames(): string[] {
  return [...CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES, ...contributedIntegrationAuditNames];
}

/** @internal Test-only: clears every registered non-core name. */
export function resetContributedIntegrationAuditNames(): void {
  contributedIntegrationAuditNames.clear();
}

/**
 * Metadata for `integrationName: 'custom_mcp'` entries. Identifiers, sizes and hashes only: argument
 * and result bodies are never logged, since they can carry user data to and from a third party.
 */
export interface CustomMcpAuditMetadata {
  connectionId: string;
  host: string;
  slug: string;
  ownerType?: McpConnectionOwnerType;
  toolName?: string;
  argsSha256?: string;
  argsBytes?: number;
  resultBytes?: number;
  durationMs?: number;
  approval?: 'auto' | 'user' | 'remembered';
  policyVerdict?: string;
  /** Discovery: tools kept, tools refused (bad name, duplicate, over a cap), tools new or changed. */
  toolCount?: number;
  droppedCount?: number;
  changedCount?: number;
  /** A description edit records the new length (0 when cleared), never the text. */
  descriptionLength?: number;
}

/**
 * Outcome of the audited operation
 */
export type IntegrationAuditOutcome = 'success' | 'failure' | 'rate_limited';

export interface IIntegrationAuditLogDocument extends Document {
  id: string;
  entityType: IntegrationAuditEntityType;
  integrationName: IntegrationAuditIntegrationName;
  action: string;
  userId?: string;
  workspaceId?: string;
  requestId: string;
  sourceIp: string;
  userAgent: string;
  outcome: IntegrationAuditOutcome;
  errorCode?: string;
  durationMs: number;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date; // Required by IMongoDocument constraint; not auto-set (timestamps.updatedAt: false)
}

export interface CreateIntegrationAuditLogInput {
  entityType: IntegrationAuditEntityType;
  integrationName: IntegrationAuditIntegrationName;
  action: string;
  userId?: string;
  workspaceId?: string;
  requestId: string;
  sourceIp: string;
  userAgent: string;
  outcome: IntegrationAuditOutcome;
  errorCode?: string;
  durationMs: number;
  metadata?: Record<string, unknown>;
}

export interface IIntegrationAuditLogRepository {
  createLog(data: CreateIntegrationAuditLogInput): Promise<IIntegrationAuditLogDocument>;
  findByDateRange(
    startDate: Date,
    endDate: Date,
    filters?: {
      entityType?: IntegrationAuditEntityType;
      integrationName?: IntegrationAuditIntegrationName;
      outcome?: IntegrationAuditOutcome;
      userId?: string;
      workspaceId?: string;
    },
    limit?: number
  ): Promise<IIntegrationAuditLogDocument[]>;
  findByUser(userId: string, limit?: number): Promise<IIntegrationAuditLogDocument[]>;
  findByIntegration(
    integrationName: IntegrationAuditIntegrationName,
    limit?: number
  ): Promise<IIntegrationAuditLogDocument[]>;
  cleanupOldLogs(olderThanDays: number): Promise<number>;
}

const IntegrationAuditLogSchema = new Schema<IIntegrationAuditLogDocument>(
  {
    entityType: {
      type: String,
      required: true,
      enum: [...INTEGRATION_AUDIT_ENTITY_TYPES],
    },
    integrationName: {
      type: String,
      required: true,
      // Write-time only: reads never validate, so rows under a since-unregistered name still list.
      validate: {
        validator: isIntegrationAuditName,
        message: 'integrationName `{VALUE}` is not a registered integration audit name',
      },
    },
    action: { type: String, required: true },
    userId: { type: String, index: true },
    workspaceId: { type: String },
    requestId: { type: String, required: true },
    sourceIp: { type: String, required: true },
    userAgent: { type: String, required: true },
    outcome: {
      type: String,
      required: true,
      enum: ['success', 'failure', 'rate_limited'],
    },
    errorCode: { type: String },
    durationMs: { type: Number, required: true },
    metadata: { type: Map, of: Schema.Types.Mixed, default: {} },
  },
  {
    toJSON: {
      virtuals: true,
      transform: function (_doc, ret) {
        if (ret.metadata instanceof Map) {
          ret.metadata = Object.fromEntries(ret.metadata);
        }
        return ret;
      },
    },
    toObject: {
      virtuals: true,
      transform: function (_doc, ret) {
        if (ret.metadata instanceof Map) {
          ret.metadata = Object.fromEntries(ret.metadata);
        }
        return ret;
      },
    },
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

// Indexes for common SOC 2 compliance queries
IntegrationAuditLogSchema.index({ createdAt: -1 });
IntegrationAuditLogSchema.index({ integrationName: 1, createdAt: -1 });
IntegrationAuditLogSchema.index({ entityType: 1, createdAt: -1 });
IntegrationAuditLogSchema.index({ outcome: 1 });
IntegrationAuditLogSchema.index({ userId: 1, createdAt: -1 });
IntegrationAuditLogSchema.index({ workspaceId: 1, createdAt: -1 });
IntegrationAuditLogSchema.index({ requestId: 1 });

/**
 * TTL on createdAt: these audit logs are kept for 12 months.
 *
 * Mongo does not apply a changed expireAfterSeconds to an index that already exists, so changing
 * this value needs a collMod migration (see 20260921235951_set-integration-audit-log-retention).
 */
export const INTEGRATION_AUDIT_LOG_RETENTION_SECONDS = 365 * 24 * 60 * 60;

IntegrationAuditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: INTEGRATION_AUDIT_LOG_RETENTION_SECONDS });

class IntegrationAuditLogRepository
  extends BaseRepository<IIntegrationAuditLogDocument>
  implements IIntegrationAuditLogRepository
{
  constructor() {
    super(IntegrationAuditLogModel);
  }

  async createLog(data: CreateIntegrationAuditLogInput): Promise<IIntegrationAuditLogDocument> {
    const result = await this.model.create(data);
    return result.toJSON() as unknown as IIntegrationAuditLogDocument;
  }

  async findByDateRange(
    startDate: Date,
    endDate: Date,
    filters: {
      entityType?: IntegrationAuditEntityType;
      integrationName?: IntegrationAuditIntegrationName;
      outcome?: IntegrationAuditOutcome;
      userId?: string;
      workspaceId?: string;
    } = {},
    limit = 100
  ): Promise<IIntegrationAuditLogDocument[]> {
    const query: Record<string, unknown> = {
      createdAt: { $gte: startDate, $lte: endDate },
    };

    if (filters.entityType) query.entityType = filters.entityType;
    if (filters.integrationName) query.integrationName = filters.integrationName;
    if (filters.outcome) query.outcome = filters.outcome;
    if (filters.userId) query.userId = filters.userId;
    if (filters.workspaceId) query.workspaceId = filters.workspaceId;

    return this.model.find(query).sort({ createdAt: -1 }).limit(limit);
  }

  async findByUser(userId: string, limit = 50): Promise<IIntegrationAuditLogDocument[]> {
    return this.model.find({ userId }).sort({ createdAt: -1 }).limit(limit);
  }

  async findByIntegration(
    integrationName: IntegrationAuditIntegrationName,
    limit = 50
  ): Promise<IIntegrationAuditLogDocument[]> {
    return this.model.find({ integrationName }).sort({ createdAt: -1 }).limit(limit);
  }

  async cleanupOldLogs(olderThanDays: number): Promise<number> {
    const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
    const result = await this.model.deleteMany({ createdAt: { $lt: cutoffDate } });
    return result.deletedCount || 0;
  }
}

export const IntegrationAuditLogModel: Model<IIntegrationAuditLogDocument> =
  (mongoose.models.IntegrationAuditLog as unknown as Model<IIntegrationAuditLogDocument>) ??
  model<IIntegrationAuditLogDocument>('IntegrationAuditLog', IntegrationAuditLogSchema);

export const integrationAuditLogRepository = new IntegrationAuditLogRepository();
