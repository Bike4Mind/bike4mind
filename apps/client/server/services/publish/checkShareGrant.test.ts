import { describe, it, expect, vi } from 'vitest';
import { checkShareGrant } from './checkShareGrant';

const page = { ownerId: 'owner1', tier: 'user' as const, scopeId: 'owner1', publishedAs: undefined, ownerOnly: false };

describe('owner-only pages with a stored share grant', () => {
  const gated = { ...page, ownerOnly: true, accessGate: { kind: 'passphrase' as const } };

  it('requires an authenticated owner', async () => {
    expect(await checkShareGrant(gated, { passphraseVerified: true })).toMatchObject({ ok: false, status: 401 });
    expect(await checkShareGrant(gated, { user: { id: 'viewer1', isAdmin: true } })).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it('preserves a read by the owner', async () => {
    expect(await checkShareGrant(gated, { user: { id: 'owner1' } })).toEqual({ ok: true });
  });
});

describe('checkShareGrant (Tier 1: token possession = read)', () => {
  it('grants read on a resolved token hit, regardless of visibility or caller', async () => {
    expect(await checkShareGrant(page, {})).toEqual({
      ok: true,
    });
  });

  it('grants read even for an anonymous caller (no user in context)', async () => {
    expect(await checkShareGrant(page, { user: undefined })).toEqual({ ok: true });
  });
});

// -- Tiers 2+3 (issue #383): accessGate layered on top of token possession -----

const { mockOrg } = vi.hoisted(() => ({ mockOrg: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  Organization: {
    findById: () => ({ select: () => ({ lean: () => Promise.resolve(mockOrg()) }) }),
  },
  User: {
    findById: () => ({
      select: () => ({ lean: () => Promise.resolve({ email: 'jo@acme.com', emailVerified: true }) }),
    }),
  },
}));

describe('checkShareGrant - passphrase gate on a token link', () => {
  const gated = {
    ...page,
    accessGate: { kind: 'passphrase' as const },
  };

  it('token alone is NOT enough once a passphrase gate is set', async () => {
    expect(await checkShareGrant(gated, {})).toMatchObject({ ok: false, status: 401, reason: 'passphrase' });
  });
  it('token + verified proof unlocks', async () => {
    expect(await checkShareGrant(gated, { passphraseVerified: true })).toEqual({ ok: true });
  });
  it('owner bypasses their own gate', async () => {
    expect(await checkShareGrant(gated, { user: { id: 'owner1' } })).toEqual({ ok: true });
  });
  it('an owner who has left the org no longer bypasses the gate on an org-tier page', async () => {
    mockOrg.mockResolvedValue({ userId: 'boss', users: [{ userId: 'mgr' }], adminUserIds: ['mgr'] });
    const orgGated = { ...gated, tier: 'organization' as const, scopeId: 'b'.repeat(24) };
    expect(await checkShareGrant(orgGated, { user: { id: 'owner1' } })).toMatchObject({
      ok: false,
      status: 401,
      reason: 'passphrase',
    });
  });
});

describe('checkShareGrant - domain gate on a token link', () => {
  const gated = {
    ...page,
    accessGate: { kind: 'domain' as const, allowedDomains: ['acme.com'] },
  };

  it('anonymous token holder must sign in (401 + reason domain)', async () => {
    expect(await checkShareGrant(gated, {})).toMatchObject({ ok: false, status: 401, reason: 'domain' });
  });
  it('logged-in verified allowlisted domain unlocks', async () => {
    // Domain-gate success also reports the viewer's registrable domain for auditing.
    expect(await checkShareGrant(gated, { user: { id: 'viewer1' } })).toMatchObject({ ok: true });
  });
});
