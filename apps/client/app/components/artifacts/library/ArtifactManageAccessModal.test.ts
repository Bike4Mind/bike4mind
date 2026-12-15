// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import type { ManagedArtifact } from '@client/app/utils/publishApi';

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn() } }));

const { withPageGate } = await import('./ArtifactManageAccessModal');

const page = (publicId: string, gateKind?: ManagedArtifact['gateKind']): ManagedArtifact => ({
  publicId,
  tier: 'user',
  scopeId: 'u1',
  slug: publicId,
  title: publicId,
  visibility: 'public',
  source: { kind: 'bundle' },
  gateKind,
});

describe('withPageGate', () => {
  const cached = { pages: [page('a'), page('b', 'domain')], total: 250 };

  it('sets a gate on the matching page and keeps the server total', () => {
    const next = withPageGate(cached, 'a', { kind: 'passphrase' });
    expect(next).toEqual({ pages: [page('a', 'passphrase'), page('b', 'domain')], total: 250 });
  });

  it('removes a gate from the matching page and keeps the server total', () => {
    const next = withPageGate(cached, 'b', null);
    expect(next?.pages.map(row => row.gateKind)).toEqual([undefined, undefined]);
    expect(next?.total).toBe(250);
  });

  it('leaves an unloaded cache empty', () => {
    expect(withPageGate(undefined, 'a', { kind: 'passphrase' })).toBeUndefined();
  });
});
