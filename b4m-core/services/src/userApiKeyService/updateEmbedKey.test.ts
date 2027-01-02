import { describe, it, expect, vi, beforeEach } from 'vitest';
import { updateEmbedKey } from './updateEmbedKey';
import { ApiKeyScope, IUserApiKeyDocument, IUserApiKeyRepository } from '@bike4mind/common';

// Seed a stored key and echo mutations back so we can assert what was persisted.
const makeRepo = (stored: Partial<IUserApiKeyDocument> | null, orgKey: Partial<IUserApiKeyDocument> | null = null) =>
  ({
    findByUserIdAndId: vi.fn().mockResolvedValue(stored),
    findByOrganizationIdsAndId: vi.fn().mockResolvedValue(orgKey),
    update: vi.fn().mockResolvedValue(undefined),
  }) as unknown as IUserApiKeyRepository;

const makeOrgs = (administeredOrgIds: string[] = []) =>
  ({
    findIdsAdministeredBy: vi.fn().mockResolvedValue(administeredOrgIds),
  }) as unknown as { findIdsAdministeredBy: (userId: string) => Promise<string[]> };

// Bind-time ownership resolves the agent, so every rebind needs this adapter.
// Default: an agent personally owned by the key owner (`user1`).
const makeAgents = (agent: { userId?: string; organizationId?: string } | null = { userId: 'user1' }) => ({
  findById: vi.fn().mockResolvedValue(agent),
});

const deps = (repo: IUserApiKeyRepository, orgs = makeOrgs(), agents = makeAgents()) => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: { userApiKeys: repo, organizations: orgs, agents: agents as any },
});

const embedKey = (): Partial<IUserApiKeyDocument> => ({
  id: 'key-1',
  name: 'Embed key',
  userId: 'user1',
  organizationId: 'org-1',
  scopes: [ApiKeyScope.EMBED_CHAT],
  agentId: 'agent-1',
  allowedOrigins: ['https://example.com'],
  branding: { displayName: 'Acme Assistant' },
});

describe('userApiKeyService - updateEmbedKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('updates only the provided fields, leaving the rest intact', async () => {
    const stored = embedKey();
    const repo = makeRepo(stored);
    const orgs = makeOrgs();

    const result = await updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo, orgs));

    expect(result.agentId).toBe('agent-2');
    expect(result.allowedOrigins).toEqual(['https://example.com']);
    expect(result.branding).toEqual({ displayName: 'Acme Assistant' });
    expect(repo.update).toHaveBeenCalledWith({ id: 'key-1', agentId: 'agent-2' });
    // Lazy resolution: a minter-owned hit never consults the org-admin path.
    expect(orgs.findIdsAdministeredBy).not.toHaveBeenCalled();
    expect(repo.findByOrganizationIdsAndId).not.toHaveBeenCalled();
  });

  it('normalizes and dedupes a replacement origin list', async () => {
    const repo = makeRepo(embedKey());

    const result = await updateEmbedKey(
      'user1',
      { keyId: 'key-1', allowedOrigins: ['https://A.example.com', 'https://a.example.com'] },
      deps(repo)
    );

    expect(result.allowedOrigins).toEqual(['https://a.example.com']);
  });

  it('clears the allow-list when given an empty array', async () => {
    const repo = makeRepo(embedKey());

    const result = await updateEmbedKey('user1', { keyId: 'key-1', allowedOrigins: [] }, deps(repo));

    expect(result.allowedOrigins).toEqual([]);
    expect(repo.update).toHaveBeenCalledWith({ id: 'key-1', allowedOrigins: [] });
  });

  it('opts OAuth clients into identified sessions, deduped, and turns it off with an empty list', async () => {
    const repo = makeRepo(embedKey());

    const enabled = await updateEmbedKey(
      'user1',
      { keyId: 'key-1', identifiedClientIds: ['client-a', 'client-a', 'client-b'] },
      deps(repo)
    );
    expect(enabled.identifiedClientIds).toEqual(['client-a', 'client-b']);
    expect(repo.update).toHaveBeenCalledWith({ id: 'key-1', identifiedClientIds: ['client-a', 'client-b'] });

    const disabled = await updateEmbedKey('user1', { keyId: 'key-1', identifiedClientIds: [] }, deps(repo));
    expect(disabled.identifiedClientIds).toEqual([]);
  });

  it('turns signed-in only on and off', async () => {
    const repo = makeRepo(embedKey());
    const on = await updateEmbedKey('user1', { keyId: 'key-1', identifiedOnly: true }, deps(repo));
    expect(on.identifiedOnly).toBe(true);
    expect(repo.update).toHaveBeenCalledWith({ id: 'key-1', identifiedOnly: true });

    const off = await updateEmbedKey('user1', { keyId: 'key-1', identifiedOnly: false }, deps(repo));
    expect(off.identifiedOnly).toBe(false);
    await expect(
      updateEmbedKey('user1', { keyId: 'key-1', identifiedOnly: 'yes' as unknown as boolean }, deps(repo))
    ).rejects.toThrow();
  });

  it('sets data sources deduped, clears them with an empty list, and caps them at three', async () => {
    const repo = makeRepo(embedKey());
    const set = await updateEmbedKey('user1', { keyId: 'key-1', dataSources: ['c1', 'c1', 'c2'] }, deps(repo));
    expect(set.dataSources).toEqual(['c1', 'c2']);
    expect(repo.update).toHaveBeenCalledWith({ id: 'key-1', dataSources: ['c1', 'c2'] });

    const cleared = await updateEmbedKey('user1', { keyId: 'key-1', dataSources: [] }, deps(repo));
    expect(cleared.dataSources).toEqual([]);
    await expect(
      updateEmbedKey('user1', { keyId: 'key-1', dataSources: ['a', 'b', 'c', 'd'] }, deps(repo))
    ).rejects.toThrow();
  });

  it('replaces the branding fields', async () => {
    const repo = makeRepo(embedKey());

    const result = await updateEmbedKey(
      'user1',
      { keyId: 'key-1', branding: { displayName: 'New Name', primaryColor: '#336699' } },
      deps(repo)
    );

    expect(result.branding).toEqual({ displayName: 'New Name', primaryColor: '#336699' });
  });

  it('lets an org admin configure a key billed to an org they administer (not the minter)', async () => {
    // Minter-miss, but the caller administers org-1 and the key is org-1-billed.
    const repo = makeRepo(null, embedKey());
    const orgs = makeOrgs(['org-1']);

    const result = await updateEmbedKey(
      'admin-user',
      { keyId: 'key-1', agentId: 'agent-2' },
      deps(repo, orgs, makeAgents({ organizationId: 'org-1' }))
    );

    expect(result.agentId).toBe('agent-2');
    expect(orgs.findIdsAdministeredBy).toHaveBeenCalledWith('admin-user', 'manageKeys');
    expect(repo.findByOrganizationIdsAndId).toHaveBeenCalledWith(['org-1'], 'key-1');
    expect(repo.update).toHaveBeenCalled();
  });

  it("throws NotFound when the caller neither minted nor administers the key's org", async () => {
    // Minter-miss AND the org-admin resolver misses (caller administers nothing / a different org).
    const repo = makeRepo(null, null);
    const orgs = makeOrgs([]);

    await expect(
      updateEmbedKey('other-user', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo, orgs))
    ).rejects.toThrow(/not found/);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects configuring a key without the embed:chat scope', async () => {
    const repo = makeRepo({ ...embedKey(), scopes: [ApiKeyScope.AI_CHAT] });

    await expect(updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo))).rejects.toThrow(
      /Only embed:chat keys/
    );
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('fails closed on a rebind when the agents adapter is absent, even though the type now requires it', async () => {
    // The type requires `agents`; this pins the runtime guard for a caller that bypasses the type
    // (as-cast). A rebind must never skip the agent-ownership check, so a missing adapter throws.
    const repo = makeRepo(embedKey());
    const noAgents = { db: { userApiKeys: repo, organizations: makeOrgs() } } as any;
    await expect(updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, noAgents)).rejects.toThrow(
      /agents adapter is required/i
    );
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('throws NotFound when the key does not belong to the user', async () => {
    const repo = makeRepo(null);

    await expect(updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo))).rejects.toThrow(
      /not found/
    );
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a malformed origin', async () => {
    const repo = makeRepo(embedKey());

    await expect(
      updateEmbedKey('user1', { keyId: 'key-1', allowedOrigins: ['http://example.com'] }, deps(repo))
    ).rejects.toThrow(/normalized https origin/);
    expect(repo.update).not.toHaveBeenCalled();
  });

  // Branding format validation (shared EmbedBrandingSchema): removing the schema
  // from updateEmbedKeySchema lets any of these persist.
  it.each([
    ['a javascript: logo URL', { logoUrl: 'javascript:alert(1)' }],
    ['an http: logo URL', { logoUrl: 'http://example.com/logo.png' }],
    ['a non-hex primaryColor', { primaryColor: 'red;}body{background:url(//evil)' }],
    ['an overlong displayName', { displayName: 'a'.repeat(65) }],
  ])('rejects branding with %s', async (_label, branding) => {
    const repo = makeRepo(embedKey());

    await expect(updateEmbedKey('user1', { keyId: 'key-1', branding }, deps(repo))).rejects.toThrow();
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe('userApiKeyService - updateEmbedKey agent ownership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects a rebind to an agent owned by neither the org nor the key owner', async () => {
    const repo = makeRepo(embedKey());
    const foreign = makeAgents({ userId: 'someone-else', organizationId: 'other-org' });

    await expect(
      updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo, makeOrgs(), foreign))
    ).rejects.toThrow(/owned by the billing organization or the key owner/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a rebind to a system/global agent that has no owner at all', async () => {
    const repo = makeRepo(embedKey());
    // Both clauses must fail closed - a mismatch-only check would let this through.
    const systemAgent = makeAgents({});

    await expect(
      updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo, makeOrgs(), systemAgent))
    ).rejects.toThrow(/owned by the billing organization or the key owner/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('rejects a rebind to a missing agent', async () => {
    const repo = makeRepo(embedKey());

    await expect(
      updateEmbedKey('user1', { keyId: 'key-1', agentId: 'nope' }, deps(repo, makeOrgs(), makeAgents(null)))
    ).rejects.toThrow(/owned by the billing organization or the key owner/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('accepts an org-shared agent of the org the key bills', async () => {
    const stored = embedKey();
    const repo = makeRepo(stored);
    const orgAgent = makeAgents({ organizationId: 'org-1' });

    await updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo, makeOrgs(), orgAgent));
    expect(stored.agentId).toBe('agent-2');
  });

  it("rejects an org admin binding a teammate's key to the teammate's personal agent", async () => {
    const repo = makeRepo(null, embedKey());
    const teammateAgent = makeAgents({ userId: 'user1' });

    await expect(
      updateEmbedKey(
        'admin-user',
        { keyId: 'key-1', agentId: 'agent-2' },
        deps(repo, makeOrgs(['org-1']), teammateAgent)
      )
    ).rejects.toThrow(/only the owner of a personal agent/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it("rejects an org admin binding a teammate's key to the admin's own personal agent", async () => {
    const repo = makeRepo(null, embedKey());
    const adminAgent = makeAgents({ userId: 'admin-user' });

    await expect(
      updateEmbedKey('admin-user', { keyId: 'key-1', agentId: 'agent-2' }, deps(repo, makeOrgs(['org-1']), adminAgent))
    ).rejects.toThrow(/owned by the billing organization or the key owner/i);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('lets the key owner bind their own personal agent', async () => {
    const stored = embedKey();
    const repo = makeRepo(stored);

    await updateEmbedKey(
      'user1',
      { keyId: 'key-1', agentId: 'agent-2' },
      deps(repo, makeOrgs(), makeAgents({ userId: 'user1' }))
    );
    expect(stored.agentId).toBe('agent-2');
  });

  it('fails closed when a rebind is requested but the agents adapter is absent', async () => {
    const repo = makeRepo(embedKey());
    // agents is optional on the type; a rebind must never skip the ownership check.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const noAgents = { db: { userApiKeys: repo, organizations: makeOrgs() } } as any;

    await expect(updateEmbedKey('user1', { keyId: 'key-1', agentId: 'agent-2' }, noAgents)).rejects.toThrow(
      /agents adapter is required/i
    );
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('configures origins/branding without an agents adapter (no rebind requested)', async () => {
    const stored = embedKey();
    const repo = makeRepo(stored);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const noAgents = { db: { userApiKeys: repo, organizations: makeOrgs() } } as any;

    await updateEmbedKey('user1', { keyId: 'key-1', allowedOrigins: ['https://ok.example.com'] }, noAgents);
    expect(repo.update).toHaveBeenCalledWith(expect.objectContaining({ allowedOrigins: ['https://ok.example.com'] }));
  });
});
