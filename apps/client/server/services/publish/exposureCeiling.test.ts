import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';

const repo = vi.hoisted(() => ({ create: vi.fn(), orgFindById: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  mcpConfirmationRepository: repo,
  Organization: { findById: (id: string) => ({ select: () => ({ lean: async () => repo.orgFindById(id) }) }) },
  liveShareTokens: (page: { shareTokens?: Array<{ revokedAt?: Date | null }> }) =>
    (page.shareTokens ?? []).filter(t => !t.revokedAt),
}));
vi.mock('./publishedPageUrl', () => ({ absolutePublishUrl: (path: string) => `https://app.test${path}` }));

import {
  ConfirmationRequiredError,
  enforceExposureCeiling,
  exceedsExposureCeiling,
  opensComments,
  pageAudience,
  type ExposureCheck,
} from './exposureCeiling';

const EXPIRES = new Date('2026-12-03T13:00:00.000Z');
const key = (exposureCeiling: 'private' | 'organization' | 'public') => ({
  billingOrganizationId: null,
  keyId: 'k1',
  exposureCeiling,
});
const check = (overrides: Partial<ExposureCheck>): ExposureCheck => ({
  credential: key('private'),
  userId: 'u1',
  operation: 'updateSettings',
  publicId: 'pg1',
  to: 'public',
  summary: { title: 'Notes', from: 'private' },
  frozen: { params: { patch: { visibility: 'public' } } },
  ...overrides,
});

beforeEach(() => {
  repo.create.mockReset().mockImplementation(async () => ({ _id: 'c1', expiresAt: EXPIRES }));
});

describe('enforceExposureCeiling - organizations', () => {
  const NAMES: Record<string, string> = { orgA: 'Acme', orgB: 'Globex' };
  beforeEach(() => {
    repo.orgFindById.mockReset().mockImplementation(async (id: string) => (NAMES[id] ? { name: NAMES[id] } : null));
  });
  const summaryOf = async (organizations: ExposureCheck['organizations']) => {
    await expect(
      enforceExposureCeiling(check({ to: 'organization', summary: { from: 'organization' }, organizations }))
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
    return repo.create.mock.calls[0][0].summary;
  };

  it('names the organization the page would be shared with', async () => {
    expect(await summaryOf({ from: null, to: 'orgA' })).toEqual({
      from: 'organization',
      to: 'organization',
      to_organization: 'Acme',
    });
  });

  it('names both organizations on a move between them', async () => {
    expect(await summaryOf({ from: 'orgA', to: 'orgB' })).toMatchObject({
      to_organization: 'Globex',
      from_organization: 'Acme',
    });
  });

  it('falls back to the id for an organization with no name, and looks nothing up without one', async () => {
    expect((await summaryOf({ to: 'orgZ' })).to_organization).toBe('orgZ');
    repo.create.mockClear();
    repo.orgFindById.mockClear();
    expect(await summaryOf(undefined)).not.toHaveProperty('to_organization');
    expect(repo.orgFindById).not.toHaveBeenCalled();
  });
});

describe('exceedsExposureCeiling', () => {
  it.each([
    ['private', 'private', false],
    ['project', 'private', true],
    ['project', 'organization', false],
    ['organization', 'organization', false],
    ['public', 'organization', true],
    ['public', 'public', false],
  ] as const)('%s above a %s ceiling: %s', (to, ceiling, expected) => {
    expect(exceedsExposureCeiling(to, ceiling)).toBe(expected);
  });
});

describe('pageAudience and opensComments', () => {
  it('counts a live share link as public, and a revoked one as nothing', () => {
    expect(pageAudience({ visibility: 'private', shareTokens: [{ token: 't' }] } as never)).toBe('public');
    expect(pageAudience({ visibility: 'private', shareTokens: [{ revokedAt: new Date() }] } as never)).toBe('private');
  });

  it.each([
    [undefined, 'restricted', true],
    ['restricted', 'open', true],
    ['open', 'restricted', false],
    ['none', null, false],
  ] as const)('%s -> %s opens comments: %s', (before, after, expected) => {
    expect(opensComments(before, after)).toBe(expected);
  });
});

describe('enforceExposureCeiling', () => {
  it('lets a session and an uncapped key through without resolving the audience', async () => {
    const to = vi.fn(() => 'public' as const);
    await enforceExposureCeiling(check({ credential: undefined, to }));
    await enforceExposureCeiling(check({ credential: { billingOrganizationId: null, keyId: 'k1' }, to }));
    expect(to).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('lets a capped key act within its ceiling, or when nothing widens', async () => {
    await enforceExposureCeiling(check({ credential: key('public') }));
    await enforceExposureCeiling(check({ to: undefined }));
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('freezes an action above the ceiling and answers 202 with the confirm URL', async () => {
    const error = await enforceExposureCeiling(check({ allowanceActionId: 'a1' })).catch(e => e);
    expect(error).toBeInstanceOf(ConfirmationRequiredError);
    expect(error.statusCode).toBe(202);
    expect(error.additionalInfo).toEqual({
      status: 'needs_confirmation',
      confirmation_id: 'c1',
      confirm_url: 'https://app.test/confirm/agent-action/c1',
      expires_at: EXPIRES.toISOString(),
    });
    expect(repo.create).toHaveBeenCalledWith({
      userId: 'u1',
      credentialKeyId: 'k1',
      operation: 'updateSettings',
      publicId: 'pg1',
      frozen: { params: { patch: { visibility: 'public' } } },
      summary: { title: 'Notes', from: 'private', to: 'public' },
      allowanceActionId: 'a1',
    });
  });

  it.each(['unpublish', 'unpublishStored'] as const)('always confirms %s, even under a public ceiling', async op => {
    await expect(
      enforceExposureCeiling(check({ operation: op, to: undefined, credential: key('public') }))
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
  });

  it('accepts the replay of the frozen action and nothing else', async () => {
    const frozen = { params: { patch: { visibility: 'public' } }, at: new Date('2026-01-01T00:00:00.000Z') };
    const stored = JSON.parse(JSON.stringify(frozen));
    const replay = {
      ...key('private'),
      confirmation: { id: 'c1', operation: 'updateSettings' as const, frozen: stored },
    };

    await expect(enforceExposureCeiling(check({ credential: replay, frozen }))).resolves.toBeUndefined();
    const stale = await enforceExposureCeiling(
      check({ credential: replay, frozen: { ...frozen, at: new Date('2026-01-02T00:00:00.000Z') } })
    ).catch(e => e);
    expect(stale).toBeInstanceOf(ConflictError);
    expect(stale.additionalInfo).toEqual({ errorCode: 'confirmation_stale' });
    await expect(
      enforceExposureCeiling(check({ credential: replay, operation: 'createShareLink', frozen }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('checks the approved state when settings replay no longer widens the audience', async () => {
    const params = { patch: { visibility: 'organization' } };
    const replay = {
      ...key('private'),
      confirmation: {
        id: 'c1',
        operation: 'updateSettings' as const,
        frozen: { params, before: { organizationId: 'org_a' }, organizationId: 'org_b' },
      },
    };

    await expect(
      enforceExposureCeiling(
        check({
          credential: replay,
          to: undefined,
          frozen: { params, before: { organizationId: 'org_b' }, organizationId: 'org_b' },
        })
      )
    ).rejects.toMatchObject({ statusCode: 409, additionalInfo: { errorCode: 'confirmation_stale' } });
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('enforceExposureCeiling with a standing agent permission', () => {
  const grantAt = (visibility: string) => ({ visibility, grantedBy: 'u1', grantedAt: new Date() });
  const orgPage = (overrides: Record<string, unknown> = {}) => ({
    ownerId: 'u1',
    visibility: 'organization',
    shareTokens: [],
    agentUpdatePermission: grantAt('organization'),
    ...overrides,
  });

  it.each(['republishStored', 'restore', 'createComment', 'updateComment', 'finalize'] as const)(
    'lets %s through at the page audience while the grant is live',
    async operation => {
      await enforceExposureCeiling(check({ operation, to: 'organization', page: orgPage() }));
      expect(repo.create).not.toHaveBeenCalled();
    }
  );

  it('covers a page whose live share link already makes it public', async () => {
    const page = orgPage({ shareTokens: [{ token: 't' }] });
    await enforceExposureCeiling(check({ operation: 'republishStored', to: 'public', page }));
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('confirms an action that opens the page wider than it is now', async () => {
    await expect(
      enforceExposureCeiling(check({ operation: 'finalize', to: 'public', page: orgPage() }))
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
  });

  it('confirms an action that widens in a way the audience does not show', async () => {
    await expect(
      enforceExposureCeiling(
        check({ operation: 'finalize', to: 'organization', page: orgPage(), widensOtherwise: true })
      )
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
  });

  it('confirms once the page moved off the visibility it was granted at', async () => {
    const page = orgPage({ visibility: 'public', agentUpdatePermission: grantAt('organization') });
    await expect(
      enforceExposureCeiling(check({ operation: 'republishStored', to: 'public', page }))
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
  });

  it("confirms another user's key on the owner's granted page", async () => {
    await expect(
      enforceExposureCeiling(check({ userId: 'u2', operation: 'createComment', to: 'organization', page: orgPage() }))
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u2', operation: 'createComment' }));
  });

  it('matches an ObjectId owner by its string form', async () => {
    const ownerId = { toString: () => 'u1' };
    await enforceExposureCeiling(check({ operation: 'restore', to: 'organization', page: orgPage({ ownerId }) }));
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('confirms under a grant someone other than the owner made', async () => {
    const page = orgPage({ agentUpdatePermission: { ...grantAt('organization'), grantedBy: 'manager1' } });
    await expect(
      enforceExposureCeiling(check({ operation: 'republishStored', to: 'organization', page }))
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
  });

  it('confirms with no grant, and with no page', async () => {
    await expect(
      enforceExposureCeiling(
        check({ operation: 'republishStored', to: 'organization', page: orgPage({ agentUpdatePermission: null }) })
      )
    ).rejects.toBeInstanceOf(ConfirmationRequiredError);
    await expect(enforceExposureCeiling(check({ operation: 'finalize', to: 'organization' }))).rejects.toBeInstanceOf(
      ConfirmationRequiredError
    );
  });

  it.each(['unpublish', 'unpublishStored', 'updateSettings', 'createShareLink', 'publishStored'] as const)(
    'never covers %s',
    async operation => {
      await expect(
        enforceExposureCeiling(check({ operation, to: 'organization', page: orgPage() }))
      ).rejects.toBeInstanceOf(ConfirmationRequiredError);
    }
  );

  it('still checks a replayed confirmation for staleness rather than waving it through', async () => {
    const credential = {
      ...key('private'),
      confirmation: { id: 'c1', operation: 'republishStored' as const, frozen: { params: { other: 1 } } },
    };
    await expect(
      enforceExposureCeiling(check({ credential, operation: 'republishStored', to: 'organization', page: orgPage() }))
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
