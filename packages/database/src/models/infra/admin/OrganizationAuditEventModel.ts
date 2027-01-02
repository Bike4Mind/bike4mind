import '../../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';

export const ORGANIZATION_AUDIT_ACTIONS = [
  'member.added',
  'member.removed',
  'member.role_changed',
  'role.created',
  'role.updated',
  'role.deleted',
  'owner.transferred',
  'invite.created',
  'invite.revoked',
  'policy.updated',
  'settings.updated',
  'retention.deleted',
  'retention.media_detached',
  'billing.updated',
  'api_key.created',
  'api_key.revoked',
  'connector.connected',
  'connector.disconnected',
  'connector.updated',
  'export.requested',
  'export.completed',
  'export.failed',
  'export.downloaded',
  'library.published',
  'library.pinned',
  'library.unpinned',
  'library.removed',
  'official_post.published',
  'official_post.updated',
  'official_post.unpublished',
  'official_post.converted',
  'org_artifact.shared',
  'org_artifact.updated',
  'org_artifact.update_undone',
  'org_artifact.access_changed',
  'org_artifact.versions_deleted',
  'org_artifact.deleted',
  'org_artifact.restored',
  'live_document.created',
  'live_document.renamed',
  'live_document.access_changed',
  'live_document.deleted',
  'live_document.restored',
] as const;

export type OrganizationAuditAction = (typeof ORGANIZATION_AUDIT_ACTIONS)[number];
export interface OrganizationAuditEvent {
  organizationId: string;
  actorUserId: string;
  action: OrganizationAuditAction;
  targetId?: string;
  occurredAt: Date;
}

const schema = new Schema<OrganizationAuditEvent>(
  {
    organizationId: { type: String, required: true, immutable: true },
    actorUserId: { type: String, required: true, immutable: true },
    action: { type: String, enum: ORGANIZATION_AUDIT_ACTIONS, required: true, immutable: true },
    targetId: { type: String, immutable: true },
    occurredAt: { type: Date, required: true, default: Date.now, immutable: true },
  },
  { versionKey: false, strict: 'throw' }
);

schema.index({ actorUserId: 1, action: 1, _id: 1 }, { name: 'organization_export_erasure_locators' });
schema.index({ organizationId: 1, occurredAt: -1, _id: -1 });
schema.index({ organizationId: 1, _id: -1 });
schema.index({ organizationId: 1, actorUserId: 1, occurredAt: -1, _id: -1 });
schema.index({ organizationId: 1, action: 1, occurredAt: -1, _id: -1 });
schema.pre(
  [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'findOneAndReplace',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
  ],
  function () {
    throw new Error('Organization audit events are append-only');
  }
);
schema.pre('save', function () {
  if (!this.isNew) throw new Error('Organization audit events are append-only');
});

export const OrganizationAuditEventModel =
  (mongoose.models.OrganizationAuditEvent as mongoose.Model<OrganizationAuditEvent> | undefined) ??
  mongoose.model<OrganizationAuditEvent>('OrganizationAuditEvent', schema);
