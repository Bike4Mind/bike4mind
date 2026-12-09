import { describe, expect, it } from 'vitest';
import { isAgentUpdatePermissionLive } from './publishedArtifact';
import { UpdatePublishedPageRequestSchema } from './publishedPagePublic';

describe('isAgentUpdatePermissionLive', () => {
  const grant = (visibility: string) => ({ visibility });

  it('is live only while the page sits at the visibility it was granted at', () => {
    expect(
      isAgentUpdatePermissionLive({ visibility: 'organization', agentUpdatePermission: grant('organization') })
    ).toBe(true);
    expect(isAgentUpdatePermissionLive({ visibility: 'public', agentUpdatePermission: grant('organization') })).toBe(
      false
    );
    expect(isAgentUpdatePermissionLive({ visibility: 'private', agentUpdatePermission: grant('organization') })).toBe(
      false
    );
  });

  it('is not live without a grant', () => {
    expect(isAgentUpdatePermissionLive({ visibility: 'public', agentUpdatePermission: null })).toBe(false);
    expect(isAgentUpdatePermissionLive({ visibility: 'public' })).toBe(false);
  });
});

describe('UpdatePublishedPageRequestSchema', () => {
  it('rejects the standing agent permission, which only the session route sets', () => {
    const body = { agent_update_permission: { visibility: 'public' } };
    expect(UpdatePublishedPageRequestSchema.safeParse(body).success).toBe(false);
    expect(UpdatePublishedPageRequestSchema.safeParse({ ...body, agentUpdatePermission: {} }).success).toBe(false);
  });
});
