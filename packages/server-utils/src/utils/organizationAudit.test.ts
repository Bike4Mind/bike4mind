import { beforeEach, describe, expect, it, vi } from 'vitest';
const create = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/infra/admin/OrganizationAuditEventModel', () => ({
  ORGANIZATION_AUDIT_ACTIONS: ['policy.updated', 'api_key.created', 'api_key.revoked'],
  OrganizationAuditEventModel: { create },
}));
import { organizationLifecycleAuditActions, recordOrganizationAuditEvent } from './organizationAudit';

describe('organization audit writer contract', () => {
  beforeEach(() => vi.clearAllMocks());
  it('writes only the explicit org-visible envelope and server time', async () => {
    await recordOrganizationAuditEvent({ organizationId: 'org', actorUserId: 'actor', action: 'policy.updated' });
    expect(create).toHaveBeenCalledWith({
      organizationId: 'org',
      actorUserId: 'actor',
      action: 'policy.updated',
      occurredAt: expect.any(Date),
    });
  });
  it('stores an ObjectId organization id in its canonical lower-case form', async () => {
    await recordOrganizationAuditEvent({
      organizationId: '65A1B2C3D4E5F60718293A4B',
      actorUserId: 'actor',
      action: 'policy.updated',
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: '65a1b2c3d4e5f60718293a4b' }));
  });
  it('rejects metadata and non-catalogued events at runtime', async () => {
    const input = {
      organizationId: 'org',
      actorUserId: 'actor',
      action: 'policy.updated' as const,
      details: { secret: 'not-stored' },
    };
    await expect(recordOrganizationAuditEvent(input)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
  it('propagates persistence failures so a surrounding transaction can roll back', async () => {
    create.mockRejectedValueOnce(new Error('unavailable'));
    await expect(
      recordOrganizationAuditEvent({ organizationId: 'org', actorUserId: 'actor', action: 'api_key.created' })
    ).rejects.toThrow('unavailable');
  });
});

describe('organizationLifecycleAuditActions', () => {
  it('files publisher list changes as a team-visible role change', () => {
    expect(organizationLifecycleAuditActions['org.publishers.updated']).toBe('member.role_changed');
  });

  it('keeps the platform-only official publishing action out of the team log', () => {
    expect(organizationLifecycleAuditActions['org.official_publishing.changed']).toBeUndefined();
  });
});
