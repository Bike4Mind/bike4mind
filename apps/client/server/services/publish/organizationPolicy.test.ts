import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  artifact: vi.fn(),
  session: vi.fn(),
  project: vi.fn(),
  sessionProjects: vi.fn(),
  file: vi.fn(),
  publicLink: vi.fn(),
  memberships: vi.fn(),
  organization: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  artifactRepository: { findOne: mocks.artifact },
  sessionRepository: { findById: mocks.session },
  projectRepository: { findById: mocks.project, findAllBySessionId: mocks.sessionProjects },
  fabFileRepository: { findById: mocks.file },
  organizationRepository: { findMembershipOrgIds: mocks.memberships, findById: mocks.organization },
  assertOrganizationPublicLink: mocks.publicLink,
}));
import {
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  ForbiddenError,
  PUBLIC_SHARING_BLOCKED,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
} from '@bike4mind/common';
import { assertPublicationPublicLink, publicationOrganizationIds } from './organizationPolicy';
beforeEach(() => {
  vi.resetAllMocks();
  for (const mock of [mocks.artifact, mocks.session, mocks.project, mocks.file]) mock.mockResolvedValue(null);
  mocks.sessionProjects.mockResolvedValue([]);
  mocks.memberships.mockResolvedValue([]);
  mocks.publicLink.mockResolvedValue(undefined);
  mocks.organization.mockResolvedValue({ id: 'key-org' });
});
describe('publication organization policy', () => {
  it('uses the source binding even when publishing into personal scope', async () => {
    mocks.artifact.mockResolvedValue({ organizationId: 'org', sessionId: 'session' });
    mocks.session.mockResolvedValue({ organizationId: 'org' });
    mocks.publicLink.mockRejectedValue(new Error('Your organization does not allow public links for this content.'));
    await expect(
      assertPublicationPublicLink({ tier: 'user', scopeId: 'owner', source: { artifactId: 'artifact' } })
    ).rejects.toThrow('does not allow public links');
    expect(mocks.publicLink).toHaveBeenCalledWith('org');
  });
  it('checks both target and source organizations', async () => {
    mocks.session.mockResolvedValue({ organizationId: 'source-org' });
    expect(
      await publicationOrganizationIds({
        tier: 'organization',
        scopeId: 'target-org',
        source: { sessionId: 'session' },
      })
    ).toEqual(['target-org', 'source-org']);
  });
  it('checks a session against the org of a project it was later added to', async () => {
    mocks.session.mockResolvedValue({});
    mocks.sessionProjects.mockResolvedValue([{ organizationId: 'project-org' }, {}]);
    expect(
      await publicationOrganizationIds({ tier: 'user', scopeId: 'owner', source: { sessionId: 'session' } })
    ).toEqual(['project-org']);
    expect(mocks.sessionProjects).toHaveBeenCalledWith('session');
  });
  it('checks every project organization reached through an artifact session', async () => {
    mocks.artifact.mockResolvedValue({ sessionId: 'nested-session' });
    mocks.session.mockResolvedValue({});
    mocks.sessionProjects.mockResolvedValue([{ organizationId: 'first-org' }, { organizationId: 'blocked-org' }]);
    mocks.publicLink.mockImplementation(async (id: string) => {
      if (id === 'blocked-org') throw new Error('public links blocked');
    });
    await expect(
      assertPublicationPublicLink({
        tier: 'user',
        scopeId: 'owner',
        source: { artifactId: 'artifact' },
      })
    ).rejects.toThrow('public links blocked');
    expect(mocks.sessionProjects).toHaveBeenCalledWith('nested-session');
    expect(mocks.publicLink.mock.calls.map(call => call[0])).toEqual(['first-org', 'blocked-org']);
  });
  it('finds a project org binding and leaves unbound legacy content personal', async () => {
    mocks.project.mockResolvedValueOnce({ organizationId: 'org' });
    expect(await publicationOrganizationIds({ tier: 'project', scopeId: 'project' })).toEqual(['org']);
    expect(
      await publicationOrganizationIds({ tier: 'user', scopeId: 'owner', source: { sessionId: 'legacy' } })
    ).toEqual([]);
    expect(mocks.memberships).not.toHaveBeenCalled();
  });
});

describe('publication organization policy with a credential', () => {
  const credential = { billingOrganizationId: null };

  it('blocks a personal page with no source when an org the owner belongs to blocks public links', async () => {
    mocks.memberships.mockResolvedValue(['open-org', 'blocked-org']);
    mocks.publicLink.mockImplementation(async (id: string) => {
      if (id === 'blocked-org') throw new Error('public links blocked');
    });
    await expect(
      assertPublicationPublicLink({ tier: 'user', scopeId: 'owner', ownerId: 'owner', credential })
    ).rejects.toThrow('public links blocked');
    expect(mocks.memberships).toHaveBeenCalledWith('owner');
  });

  it('checks the billing org of an org-billed key even when the owner has no memberships', async () => {
    expect(
      await publicationOrganizationIds({
        tier: 'user',
        scopeId: 'owner',
        ownerId: 'owner',
        credential: { billingOrganizationId: 'key-org' },
      })
    ).toEqual(['key-org']);
  });

  it('adds owner orgs after the tier org, without duplicates', async () => {
    mocks.memberships.mockResolvedValue(['target-org', 'other-org']);
    expect(
      await publicationOrganizationIds({
        tier: 'organization',
        scopeId: 'target-org',
        ownerId: 'owner',
        credential: { billingOrganizationId: 'other-org' },
      })
    ).toEqual(['target-org', 'other-org']);
  });

  it('adds owner orgs after the source org', async () => {
    mocks.artifact.mockResolvedValue({ organizationId: 'source-org' });
    mocks.memberships.mockResolvedValue(['member-org']);
    expect(
      await publicationOrganizationIds({
        tier: 'user',
        scopeId: 'owner',
        source: { artifactId: 'artifact' },
        ownerId: 'owner',
        credential,
      })
    ).toEqual(['source-org', 'member-org']);
  });

  it('reads no memberships without a credential, even with an owner', async () => {
    mocks.memberships.mockResolvedValue(['blocked-org']);
    expect(await publicationOrganizationIds({ tier: 'user', scopeId: 'owner', ownerId: 'owner' })).toEqual([]);
    expect(mocks.memberships).not.toHaveBeenCalled();
  });

  it('refuses with a 403 and the public_sharing_blocked errorCode', async () => {
    mocks.memberships.mockResolvedValue(['blocked-org']);
    mocks.publicLink.mockRejectedValue(new ForbiddenError(PUBLIC_SHARING_BLOCKED));
    await expect(
      assertPublicationPublicLink({ tier: 'user', scopeId: 'owner', ownerId: 'owner', credential })
    ).rejects.toMatchObject({
      statusCode: 403,
      message: PUBLIC_SHARING_BLOCKED,
      additionalInfo: { errorCode: PUBLIC_SHARING_BLOCKED_ERROR_CODE },
    });
  });

  it('refuses with the external_sharing_blocked errorCode, session callers included', async () => {
    mocks.publicLink.mockRejectedValue(new ForbiddenError(EXTERNAL_SHARING_BLOCKED));
    await expect(assertPublicationPublicLink({ tier: 'organization', scopeId: 'org' })).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: EXTERNAL_SHARING_BLOCKED_ERROR_CODE },
    });
  });

  it('passes other organization errors through unchanged', async () => {
    const unavailable = new ForbiddenError('The content organization is unavailable.');
    mocks.publicLink.mockRejectedValue(unavailable);
    await expect(assertPublicationPublicLink({ tier: 'organization', scopeId: 'gone' })).rejects.toBe(unavailable);
  });

  it('refuses an org-billed key whose organization is gone with a 400 to re-mint it', async () => {
    mocks.organization.mockResolvedValue(null);
    await expect(
      assertPublicationPublicLink({
        tier: 'user',
        scopeId: 'owner',
        ownerId: 'owner',
        credential: { billingOrganizationId: 'gone-org' },
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Re-mint the key'),
      additionalInfo: { errorCode: BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE },
    });
    expect(mocks.organization).toHaveBeenCalledWith('gone-org');
    expect(mocks.publicLink).not.toHaveBeenCalled();
  });

  it('reads no billing organization for a user-billed key or a session', async () => {
    await assertPublicationPublicLink({ tier: 'user', scopeId: 'owner', ownerId: 'owner', credential });
    await assertPublicationPublicLink({ tier: 'user', scopeId: 'owner' });
    expect(mocks.organization).not.toHaveBeenCalled();
  });
});
