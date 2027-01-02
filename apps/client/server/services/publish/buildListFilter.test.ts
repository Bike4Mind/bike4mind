import { describe, it, expect } from 'vitest';
import { buildListVisibilityFilter } from './buildListFilter';

describe('buildListVisibilityFilter', () => {
  const unmarkedPage = { ownerOnly: { $ne: true } };

  it("lists an admin's own pages and all unmarked pages", () => {
    expect(buildListVisibilityFilter({ userId: 'u1', isAdmin: true })).toEqual({
      $or: [{ ownerId: 'u1' }, unmarkedPage],
    });
  });

  it('non-admin sees own + ungated public', () => {
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false });
    expect(f.$or).toEqual([{ ownerId: 'u1' }, { ...unmarkedPage, visibility: 'public', accessGate: null }]);
  });

  it('excludes gated public artifacts from the non-owner clause', () => {
    // A passphrase/domain-gated public artifact must not list to a stranger: the gate holds
    // on the serve path, but the row itself disclosed the title, tags and URL parts. Matches
    // the 404 that GET /api/publish/artifacts/[id] already returns for the same case.
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false });
    const publicClause = f.$or.find(c => (c as { visibility?: string }).visibility === 'public');
    expect(publicClause).toEqual({ ...unmarkedPage, visibility: 'public', accessGate: null });
  });

  it('still lists the owner own gated artifacts', () => {
    // The ownerId clause carries no gate condition, so a gate never hides your own row.
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false });
    expect(f.$or).toContainEqual({ ownerId: 'u1' });
  });

  it('includes an org clause when the user has an organizationId', () => {
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false, userOrganizationId: 'org9' });
    expect(f.$or).toContainEqual({
      ...unmarkedPage,
      visibility: 'organization',
      tier: 'organization',
      scopeId: 'org9',
    });
  });

  it("lists a user or project page shared with the user's org by its recorded organizationId", () => {
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false, userOrganizationId: 'org9' });
    expect(f.$or).toContainEqual({
      ...unmarkedPage,
      visibility: 'organization',
      tier: { $ne: 'organization' },
      organizationId: 'org9',
    });
  });

  it('adds no org clause for a user with no org', () => {
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false });
    expect(f.$or.some(c => 'organizationId' in c || (c as { tier?: string }).tier === 'organization')).toBe(false);
  });

  it('includes a project clause for the user accessible projects', () => {
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false, userProjectIds: ['p1', 'p2'] });
    expect(f.$or).toContainEqual({
      ...unmarkedPage,
      visibility: 'project',
      tier: 'project',
      scopeId: { $in: ['p1', 'p2'] },
    });
  });

  it('omits the project clause when there are no accessible projects', () => {
    const f = buildListVisibilityFilter({ userId: 'u1', isAdmin: false, userProjectIds: [] });
    expect(f.$or.some(c => 'tier' in c && (c as { tier?: string }).tier === 'project')).toBe(false);
  });
});
