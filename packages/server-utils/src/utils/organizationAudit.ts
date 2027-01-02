import { z } from 'zod';
import { Logger } from '@bike4mind/observability';
import {
  ORGANIZATION_AUDIT_ACTIONS,
  OrganizationAuditEventModel,
  type OrganizationAuditAction,
} from '@bike4mind/database/models/infra/admin/OrganizationAuditEventModel';

// Readers match organizationId by exact string, so an ObjectId spelled in upper-case hex would file
// the event where the org's own audit view never looks.
const canonicalOrganizationId = (id: string) => (/^[0-9a-f]{24}$/i.test(id) ? id.toLowerCase() : id);

export const organizationAuditInputSchema = z
  .object({
    organizationId: z.string().min(1).max(128).transform(canonicalOrganizationId),
    actorUserId: z.string().min(1).max(128),
    action: z.enum(ORGANIZATION_AUDIT_ACTIONS),
    targetId: z.string().min(1).max(128).optional(),
  })
  .strict();

export type RecordOrganizationAuditEventInput = z.infer<typeof organizationAuditInputSchema>;

/** Await inside the mutation's transaction. Only org-visible IDs and fixed action names belong here. */
export async function recordOrganizationAuditEvent(input: RecordOrganizationAuditEventInput): Promise<void> {
  const event = organizationAuditInputSchema.parse(input);
  await OrganizationAuditEventModel.create({ ...event, occurredAt: new Date() });
}

/** For mutations that have already committed and cannot roll back on an audit failure. */
export async function recordOrganizationAuditEventSafe(input: RecordOrganizationAuditEventInput): Promise<void> {
  try {
    await recordOrganizationAuditEvent(input);
  } catch (error) {
    Logger.error('[ORGANIZATION_AUDIT_WRITE_FAILED]', { action: input.action, error });
  }
}

// Deliberately not a prefix match: new platform actions must never become customer-visible implicitly.
export const organizationLifecycleAuditActions: Readonly<Record<string, OrganizationAuditAction>> = {
  'org.admins.updated': 'member.role_changed',
  'org.publishers.updated': 'member.role_changed',
  'org.member.role_changed': 'member.role_changed',
  'org.role.created': 'role.created',
  'org.role.updated': 'role.updated',
  'org.role.deleted': 'role.deleted',
  'org.owner.transferred': 'owner.transferred',
  'org.invite.created': 'invite.created',
  'org.member_budget.updated': 'policy.updated',
  'org.custom_mcp_policy.updated': 'policy.updated',
  'org.slack_channel_api_posting.updated': 'policy.updated',
  'org.slack_channel_app_read.updated': 'policy.updated',
  'org.settings.updated': 'settings.updated',
  'org.logo.updated': 'settings.updated',
  'org.webhook.created': 'connector.connected',
  'org.webhook.updated': 'connector.updated',
  'org.webhook.deleted': 'connector.disconnected',
  'org.webhook.secret_rotated': 'connector.updated',
  'org.webhook.deliveries_replayed': 'connector.updated',
};
