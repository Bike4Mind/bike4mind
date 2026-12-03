import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';

const repo = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  mcpConfirmationRepository: repo,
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
});
