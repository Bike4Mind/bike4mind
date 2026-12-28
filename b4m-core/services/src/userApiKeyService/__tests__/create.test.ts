import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import {
  createUserApiKey,
  createExchangeUserApiKey,
  MAX_EXCHANGE_KEY_TTL_MS,
  EMBED_SPEND_CAP_MAX_CREDITS,
  API_KEY_USER_CAP_ERROR_CODE,
  MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
  MAX_ACTIVE_KEYS_PER_USER,
} from '../create';
import {
  ApiKeyScope,
  ApiKeyStatus,
  BadRequestError,
  MCP_FORBIDDEN_API_KEY_SCOPES,
  API_KEY_RATE_LIMIT_DEFAULTS,
  CreditHolderType,
  IUserApiKeyRepository,
} from '@bike4mind/common';

vi.mock('bcryptjs', async () => {
  const { bcryptMockFactory } = await import('./helpers/bcryptMock');
  return bcryptMockFactory();
});

// Mints in these suites exercise other rules; the trust gate has its own suite (trust.test.ts).
const TRUSTED = { status: 'trusted' } as const;

function makeRepo(
  overrides: Partial<{
    countActiveByUserId: ReturnType<typeof vi.fn>;
    countActiveByProductId: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    createIfUnderCap: ReturnType<typeof vi.fn>;
    updateLastUsed: ReturnType<typeof vi.fn>;
  }> = {}
) {
  const docImpl = (doc: Record<string, unknown>) => ({ ...doc, id: 'key-1', createdAt: new Date() });
  return {
    countActiveByUserId: overrides.countActiveByUserId ?? vi.fn().mockResolvedValue(0),
    countActiveByProductId: overrides.countActiveByProductId ?? vi.fn().mockResolvedValue(0),
    updateLastUsed: overrides.updateLastUsed ?? vi.fn().mockResolvedValue(undefined),
    create: overrides.create ?? vi.fn().mockImplementation(docImpl),
    createIfUnderCap: overrides.createIfUnderCap ?? vi.fn().mockImplementation(docImpl),
  };
}

const baseParams = {
  name: 'test-key',
  scopes: [ApiKeyScope.OVERWATCH_INGEST_WRITE],
  metadata: { createdFrom: 'overwatch-admin' as const, createdByUserId: 'admin-1' },
  productId: 'vibeswire',
  productName: 'VibesWire',
};

describe('createUserApiKey — overwatch ingest scope', () => {
  let repo: ReturnType<typeof makeRepo>;

  beforeEach(() => {
    repo = makeRepo();
  });

  it('creates a key with productId persisted', async () => {
    await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ productId: 'vibeswire', productName: 'VibesWire' })
    );
  });

  it('returns the raw plaintext key (only time it is exposed)', async () => {
    const result = await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    expect(result.key).toMatch(/^b4m_live_/);
  });

  it('throws BadRequestError when OVERWATCH_INGEST_WRITE used without productId', async () => {
    const params = { ...baseParams, productId: undefined };
    await expect(
      createUserApiKey('sys-1', params as any, {
        trust: TRUSTED,
        db: { userApiKeys: repo as any },
        systemUserId: 'sys-1',
      })
    ).rejects.toThrow('productId is required for overwatch-ingest:write scope');
  });

  it('enforces per-product 20-key cap (counts ACTIVE + RATE_LIMITED)', async () => {
    repo = makeRepo({ countActiveByProductId: vi.fn().mockResolvedValue(20) });
    await expect(
      createUserApiKey('sys-1', baseParams, { trust: TRUSTED, db: { userApiKeys: repo as any }, systemUserId: 'sys-1' })
    ).rejects.toThrow('Maximum 20 active ingest keys allowed per product');
  });

  it('counts ACTIVE + RATE_LIMITED toward cap (19 is under cap)', async () => {
    repo = makeRepo({ countActiveByProductId: vi.fn().mockResolvedValue(19) });
    await expect(
      createUserApiKey('sys-1', baseParams, { trust: TRUSTED, db: { userApiKeys: repo as any }, systemUserId: 'sys-1' })
    ).resolves.toBeDefined();
  });

  it('system user bypasses per-user cap (calls create directly, not createIfUnderCap)', async () => {
    repo = makeRepo({ countActiveByProductId: vi.fn().mockResolvedValue(0) });
    // systemUserId === userId: create is called directly, skipping the atomic cap check.
    await expect(
      createUserApiKey('sys-1', baseParams, { trust: TRUSTED, db: { userApiKeys: repo as any }, systemUserId: 'sys-1' })
    ).resolves.toBeDefined();
    expect(repo.create).toHaveBeenCalled();
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();
  });

  it('rogue-admin scenario: non-system user hits 10-key cap, tagged with a stable code', async () => {
    repo = makeRepo({ createIfUnderCap: vi.fn().mockResolvedValue('at_cap') });
    const error = await createUserApiKey('admin-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    }).then(
      () => null,
      (err: unknown) => err
    );

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as BadRequestError).message).toBe('Maximum 10 active API keys allowed per user');
    // The tag is the contract the OAuth ai-token route matches on; the message is not.
    expect((error as BadRequestError).additionalInfo).toEqual({ errorCode: API_KEY_USER_CAP_ERROR_CODE });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('stores createdByUserId in metadata', async () => {
    await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ createdByUserId: 'admin-1' }) })
    );
  });

  it('sets status ACTIVE on creation', async () => {
    await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ status: ApiKeyStatus.ACTIVE }));
  });
});

describe('createUserApiKey - callback signing secret', () => {
  let repo: ReturnType<typeof makeRepo>;

  beforeEach(() => {
    repo = makeRepo();
  });

  it('returns a plaintext callbackSigningSecret prefixed whsec_', async () => {
    const result = await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    expect(result.callbackSigningSecret).toMatch(/^whsec_/);
  });

  it('persists a callbackSigningSecretCreatedAt on the created document', async () => {
    await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    const [document] = repo.create.mock.calls[0];
    expect(document.callbackSigningSecretCreatedAt).toBeInstanceOf(Date);
  });

  // encryptAtRest (b4m-core/utils/src/security/secretsAtRest.ts) degrades to a
  // pass-through when no SECRET_ENCRYPTION_KEY is configured, which is the case in
  // this test environment - so the persisted field is not guaranteed to differ from
  // the plaintext here. We only pin that the document carries *some* string field
  // for it, not its ciphertext shape (that belongs to secretsAtRest's own tests).
  it('passes a callbackSigningSecret string through to the persisted document', async () => {
    const result = await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });
    const [document] = repo.create.mock.calls[0];
    expect(typeof document.callbackSigningSecret).toBe('string');
    expect(result.callbackSigningSecret).toMatch(/^whsec_/);
  });
});

describe('createUserApiKey - SHA-256 key digest', () => {
  it('persists the hex SHA-256 of the raw key with no bcrypt hash, and never returns either', async () => {
    const repo = makeRepo();
    const result = await createUserApiKey('sys-1', baseParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo as any },
      systemUserId: 'sys-1',
    });

    const [document] = repo.create.mock.calls[0];
    expect(document.keyDigest).toBe(createHash('sha256').update(result.key).digest('hex'));
    expect(document).not.toHaveProperty('keyHash');
    expect(result).not.toHaveProperty('keyDigest');
    expect(result).not.toHaveProperty('keyHash');
  });
});

describe('createUserApiKey — embed keys (epic #41)', () => {
  let repo: ReturnType<typeof makeRepo>;
  const adapters = () => ({
    trust: TRUSTED,
    db: {
      userApiKeys: repo as any,
      agents: { findById: vi.fn().mockResolvedValue({ organizationId: 'org-1', userId: 'user1' }) } as any,
    },
  });
  // A coherent embed key is always org-billed (billingOwnerType Organization +
  // organizationId), mirroring assertEmbedCredential at serve/session time.
  const embedParams = {
    name: 'Embed key',
    scopes: [ApiKeyScope.EMBED_CHAT],
    metadata: { createdFrom: 'dashboard' as const },
    agentId: 'agent-1',
    billingOwnerType: CreditHolderType.Organization,
    organizationId: 'org-1',
  };

  beforeEach(() => {
    repo = makeRepo();
  });

  it('rejects embed:chat paired with any other scope', async () => {
    // An embed key ships in public page HTML, so a second scope would hand every
    // widget visitor whatever else the minter attached.
    await expect(
      createUserApiKey('user1', { ...embedParams, scopes: [ApiKeyScope.EMBED_CHAT, ApiKeyScope.AI_CHAT] }, adapters())
    ).rejects.toThrow(/must be the only scope/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an agentId owned by neither the billing org nor the minter', async () => {
    const foreign = {
      trust: TRUSTED,
      db: {
        userApiKeys: repo as any,
        agents: { findById: vi.fn().mockResolvedValue({ organizationId: 'other-org', userId: 'someone' }) } as any,
      },
    };
    await expect(createUserApiKey('user1', embedParams, foreign)).rejects.toThrow(/owned by the billing organization/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects a system/global agent, which is owned by nobody', async () => {
    const systemAgent = {
      trust: TRUSTED,
      db: { userApiKeys: repo as any, agents: { findById: vi.fn().mockResolvedValue({}) } as any },
    };
    await expect(createUserApiKey('user1', embedParams, systemAgent)).rejects.toThrow(
      /owned by the billing organization/i
    );
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an agentId that does not resolve', async () => {
    const missing = {
      trust: TRUSTED,
      db: { userApiKeys: repo as any, agents: { findById: vi.fn().mockResolvedValue(null) } as any },
    };
    await expect(createUserApiKey('user1', embedParams, missing)).rejects.toThrow(/owned by the billing organization/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('fails closed when the agents adapter is absent, even though the type now requires it', async () => {
    // The type requires `agents`; this pins the runtime guard for a caller that bypasses the
    // type (as-cast). An embed key ships in public HTML, so the ownership check must never be
    // skippable - a missing adapter throws rather than minting a key with an unverified agent.
    const noAgents = { trust: TRUSTED, db: { userApiKeys: repo as any } } as any;
    await expect(createUserApiKey('user1', embedParams, noAgents)).rejects.toThrow(/agents adapter is required/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('persists agentId, normalized origins, and branding', async () => {
    const result = await createUserApiKey(
      'user1',
      {
        ...embedParams,
        allowedOrigins: ['https://example.com', 'https://example.com', 'https://Widgets.example.org'],
        branding: { displayName: 'Acme Assistant', hideBranding: true },
      },
      adapters()
    );
    expect(result.agentId).toBe('agent-1');
    // EmbedOriginsSchema lowercases + dedupes.
    expect(result.allowedOrigins).toEqual(['https://example.com', 'https://widgets.example.org']);
    expect(result.branding).toEqual({ displayName: 'Acme Assistant', hideBranding: true });
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        allowedOrigins: ['https://example.com', 'https://widgets.example.org'],
      }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('requires an agentId when the embed:chat scope is present', async () => {
    const { agentId: _omit, ...noAgent } = embedParams;
    await expect(createUserApiKey('user1', noAgent, adapters())).rejects.toThrow(
      /agentId is required for embed:chat scope/
    );
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an empty-string agentId (never a meaningful binding)', async () => {
    await expect(createUserApiKey('user1', { ...embedParams, agentId: '' }, adapters())).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('mints a coherent org-billed embed key', async () => {
    const result = await createUserApiKey('user1', embedParams, adapters());
    expect(result.billingOwnerType).toBe(CreditHolderType.Organization);
    expect(result.organizationId).toBe('org-1');
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'org-1',
      }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('rejects an embed:chat key without organization billing (default User)', async () => {
    const { billingOwnerType: _bt, organizationId: _oid, ...noOrg } = embedParams;
    await expect(createUserApiKey('user1', noOrg, adapters())).rejects.toThrow(/organization billing/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an embed:chat key with Organization billing but no organizationId', async () => {
    const { organizationId: _oid, ...noOrgId } = embedParams;
    await expect(createUserApiKey('user1', noOrgId, adapters())).rejects.toThrow(/organization billing/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects agentId without the embed:chat scope', async () => {
    await expect(
      createUserApiKey(
        'user1',
        { ...baseParams, productId: undefined, scopes: [ApiKeyScope.AI_CHAT], agentId: 'agent-1' },
        adapters()
      )
    ).rejects.toThrow(/require the embed:chat scope/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects allowedOrigins without the embed:chat scope (including an explicit empty array)', async () => {
    await expect(
      createUserApiKey(
        'user1',
        {
          name: 'x',
          scopes: [ApiKeyScope.AI_CHAT],
          metadata: { createdFrom: 'dashboard' as const },
          allowedOrigins: [],
        },
        adapters()
      )
    ).rejects.toThrow(/require the embed:chat scope/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects branding without the embed:chat scope', async () => {
    await expect(
      createUserApiKey(
        'user1',
        {
          name: 'x',
          scopes: [ApiKeyScope.AI_CHAT],
          metadata: { createdFrom: 'dashboard' as const },
          branding: { displayName: 'x' },
        },
        adapters()
      )
    ).rejects.toThrow(/require the embed:chat scope/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects a non-https (or otherwise malformed) origin', async () => {
    await expect(
      createUserApiKey('user1', { ...embedParams, allowedOrigins: ['http://example.com'] }, adapters())
    ).rejects.toThrow(/normalized https origin/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  // Branding format validation (shared EmbedBrandingSchema): removing the schema
  // from createUserApiKeySchema lets any of these mint.
  it.each([
    ['a javascript: logo URL', { logoUrl: 'javascript:alert(1)' }],
    ['a data: logo URL', { logoUrl: 'data:image/png;base64,xx' }],
    ['a non-hex primaryColor', { primaryColor: 'rgb(0,0,0)' }],
    ['an overlong displayName', { displayName: 'a'.repeat(65) }],
  ])('rejects branding with %s', async (_label, branding) => {
    await expect(createUserApiKey('user1', { ...embedParams, branding }, adapters())).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects more than EMBED_ORIGINS_MAX origins', async () => {
    const tooMany = Array.from({ length: 6 }, (_, i) => `https://site${i}.example.com`);
    await expect(createUserApiKey('user1', { ...embedParams, allowedOrigins: tooMany }, adapters())).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('persists and echoes spendCap on an embed key', async () => {
    const result = await createUserApiKey('user1', { ...embedParams, spendCap: 5000 }, adapters());
    expect(result.spendCap).toBe(5000);
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ spendCap: 5000 }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('allows an embed key with no spendCap (uncapped)', async () => {
    const result = await createUserApiKey('user1', embedParams, adapters());
    expect(result.spendCap).toBeUndefined();
  });

  it('rejects spendCap without the embed:chat scope', async () => {
    await expect(
      createUserApiKey(
        'user1',
        {
          name: 'x',
          scopes: [ApiKeyScope.AI_CHAT],
          metadata: { createdFrom: 'dashboard' as const },
          spendCap: 5000,
        },
        adapters()
      )
    ).rejects.toThrow(/require the embed:chat scope/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it.each([
    ['zero', 0],
    ['negative', -100],
    ['fractional', 10.5],
    ['above the ceiling', EMBED_SPEND_CAP_MAX_CREDITS + 1],
    ['a non-number', '100' as unknown as number],
  ])('rejects a spendCap that is %s', async (_label, spendCap) => {
    await expect(createUserApiKey('user1', { ...embedParams, spendCap }, adapters())).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('accepts a spendCap at exactly the ceiling', async () => {
    const result = await createUserApiKey(
      'user1',
      { ...embedParams, spendCap: EMBED_SPEND_CAP_MAX_CREDITS },
      adapters()
    );
    expect(result.spendCap).toBe(EMBED_SPEND_CAP_MAX_CREDITS);
  });

  it('allows an embed:chat key with no origins, and with an explicit empty array', async () => {
    const noOrigins = await createUserApiKey('user1', embedParams, adapters());
    expect(noOrigins.agentId).toBe('agent-1');
    expect(noOrigins.allowedOrigins).toBeUndefined();

    const emptyArray = await createUserApiKey('user1', { ...embedParams, allowedOrigins: [] }, adapters());
    expect(emptyArray.allowedOrigins).toEqual([]);
  });
});

describe('createUserApiKey - per-user cap pools', () => {
  const SHARED_PATH_EXCHANGE_ERROR = 'oauth-exchange keys are minted only by the AI-token exchange';
  const exchangeParams = {
    name: 'AI (federated: VibesWire)',
    scopes: [ApiKeyScope.AI_GENERATE],
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    metadata: { oauthClientId: 'client-a' },
  };
  const dashboardParams = {
    name: 'my key',
    scopes: [ApiKeyScope.AI_GENERATE],
    metadata: { createdFrom: 'dashboard' as const },
  };

  // Only the userApiKeys members createUserApiKey touches are stubbed.
  const adapters = (repo: ReturnType<typeof makeRepo>) =>
    ({ trust: TRUSTED, db: { userApiKeys: repo }, systemUserId: 'sys-1' }) as unknown as Parameters<
      typeof createUserApiKey
    >[2];

  async function mintError(
    params: Parameters<typeof createUserApiKey>[1] | Parameters<typeof createExchangeUserApiKey>[1],
    repo: ReturnType<typeof makeRepo>,
    mint: (...a: any[]) => Promise<unknown> = createExchangeUserApiKey // any: both entry points share this call shape
  ) {
    return mint('user-1', params, adapters(repo)).then(
      () => null,
      (err: unknown) => err as BadRequestError
    );
  }

  it('routes an exchange mint through the oauth-exchange pool', async () => {
    const repo = makeRepo();
    await createExchangeUserApiKey('user-1', exchangeParams, adapters(repo));
    expect(repo.createIfUnderCap).toHaveBeenCalledTimes(1);
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
      'oauth-exchange'
    );
  });

  it.each(['paid', 'unpaid'] as const)('stores payerStanding %s on an exchange key', async payerStanding => {
    const repo = makeRepo();
    const result = await createExchangeUserApiKey(
      'user-1',
      { ...exchangeParams, metadata: { oauthClientId: 'client-a', payerStanding } },
      adapters(repo)
    );
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ payerStanding }) }),
      MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
      'oauth-exchange'
    );
    expect(result.metadata).toMatchObject({ payerStanding });
  });

  it('rejects an unknown payerStanding at the zod boundary', async () => {
    const error = await mintError(
      { ...exchangeParams, metadata: { oauthClientId: 'client-a', payerStanding: 'bogus' } } as never,
      makeRepo()
    );
    expect(error).not.toBeNull();
  });

  it('routes a dashboard mint through the standard pool', async () => {
    const repo = makeRepo();
    await createUserApiKey('user-1', dashboardParams, adapters(repo));
    expect(repo.createIfUnderCap).toHaveBeenCalledTimes(1);
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('lets an exchange mint through regardless of the standard pool state', async () => {
    const repo = makeRepo();
    await expect(createExchangeUserApiKey('user-1', exchangeParams, adapters(repo))).resolves.toBeDefined();
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.anything(),
      MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
      'oauth-exchange'
    );
  });

  it('lets a dashboard mint through regardless of the exchange pool state', async () => {
    const repo = makeRepo();
    await expect(createUserApiKey('user-1', dashboardParams, adapters(repo))).resolves.toBeDefined();
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(expect.anything(), MAX_ACTIVE_KEYS_PER_USER, 'standard');
  });

  it('refuses an exchange mint when createIfUnderCap signals at_cap, tagged with the shared cap code', async () => {
    const repo = makeRepo({ createIfUnderCap: vi.fn().mockResolvedValue('at_cap') });
    const error = await mintError(exchangeParams, repo);
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error?.message).toBe(
      `Maximum ${MAX_ACTIVE_EXCHANGE_KEYS_PER_USER} concurrently authorized federated apps allowed per user`
    );
    expect(error?.additionalInfo).toEqual({ errorCode: API_KEY_USER_CAP_ERROR_CODE });
  });

  it('refuses a standard mint when createIfUnderCap signals at_cap, tagged with the shared cap code', async () => {
    const repo = makeRepo({ createIfUnderCap: vi.fn().mockResolvedValue('at_cap') });
    const error = await mintError(dashboardParams, repo, createUserApiKey);
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error?.message).toBe(`Maximum ${MAX_ACTIVE_KEYS_PER_USER} active API keys allowed per user`);
    expect(error?.additionalInfo).toEqual({ errorCode: API_KEY_USER_CAP_ERROR_CODE });
  });

  it('succeeds when createIfUnderCap returns a document (cap not hit)', async () => {
    const repo = makeRepo();
    await expect(createExchangeUserApiKey('user-1', exchangeParams, adapters(repo))).resolves.toBeDefined();
  });

  it.each([
    ['no expiresAt', { ...exchangeParams, expiresAt: undefined }],
    ['no oauthClientId', { ...exchangeParams, metadata: {} }],
  ])('refuses an exchange key with %s, so the separate pool stays short-lived and per-client', async (_l, params) => {
    const repo = makeRepo();
    const error = await mintError(params as never, repo);
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error?.message).toBe('An oauth-exchange key requires expiresAt and metadata.oauthClientId');
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('does not let the shared mint path create an oauth-exchange key', async () => {
    const repo = makeRepo();
    const error = await mintError(
      {
        ...dashboardParams,
        expiresAt: exchangeParams.expiresAt,
        metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'client-a' },
      } as never,
      repo,
      createUserApiKey
    );
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error?.message).toBe(SHARED_PATH_EXCHANGE_ERROR);
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('keeps the shared mint path out of the exchange pool for the system user too', async () => {
    const repo = makeRepo();
    const error = await mintError(
      {
        ...dashboardParams,
        expiresAt: exchangeParams.expiresAt,
        metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'client-a' },
      } as never,
      repo,
      (_u: string, p: never, a: never) => createUserApiKey('sys-1', p, a)
    );
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error?.message).toBe(SHARED_PATH_EXCHANGE_ERROR);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('accepts an exchange key expiring exactly at MAX_EXCHANGE_KEY_TTL_MS', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const repo = makeRepo();
      const expiresAt = new Date(Date.now() + MAX_EXCHANGE_KEY_TTL_MS);
      await expect(
        createExchangeUserApiKey('user-1', { ...exchangeParams, expiresAt }, adapters(repo))
      ).resolves.toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an exchange key expiring beyond MAX_EXCHANGE_KEY_TTL_MS', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const repo = makeRepo();
      const expiresAt = new Date(Date.now() + MAX_EXCHANGE_KEY_TTL_MS + 1);
      const error = await mintError({ ...exchangeParams, expiresAt }, repo);
      expect(error).toBeInstanceOf(BadRequestError);
      expect(error?.message).toBe('An oauth-exchange key may not expire more than 15 minutes from now');
      expect(repo.createIfUnderCap).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bypasses the cap for the system user on the exchange entry point and enforces the TTL max', async () => {
    const repo = makeRepo();
    await createExchangeUserApiKey('sys-1', exchangeParams, adapters(repo));
    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();

    const tooLong = { ...exchangeParams, expiresAt: new Date(Date.now() + MAX_EXCHANGE_KEY_TTL_MS + 60_000) };
    await expect(createExchangeUserApiKey('sys-1', tooLong, adapters(repo))).rejects.toBeInstanceOf(BadRequestError);
  });

  it('stamps the exchange tag itself, overriding a caller-supplied createdFrom', async () => {
    const repo = makeRepo();
    const params = { ...exchangeParams, metadata: { ...exchangeParams.metadata, createdFrom: 'dashboard' as const } };
    await createExchangeUserApiKey('user-1', params as never, adapters(repo));
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ createdFrom: 'oauth-exchange' }) }),
      MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
      'oauth-exchange'
    );
  });

  it('keeps the TTL cap exchange-only: a standard key may still expire far in the future', async () => {
    const repo = makeRepo();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await createUserApiKey('user-1', { ...dashboardParams, expiresAt }, adapters(repo));
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(expect.anything(), MAX_ACTIVE_KEYS_PER_USER, 'standard');
  });

  it('accepts an exchange key whose expiresAt is already in the past (the cap bounds the maximum only)', async () => {
    const repo = makeRepo();
    await expect(
      createExchangeUserApiKey('user-1', { ...exchangeParams, expiresAt: new Date(Date.now() - 1000) }, adapters(repo))
    ).resolves.toBeDefined();
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.anything(),
      MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
      'oauth-exchange'
    );
  });
});

const chatParams = {
  name: 'Test key',
  scopes: [ApiKeyScope.AI_CHAT],
  metadata: { createdFrom: 'dashboard' as const },
};

describe('userApiKeyService - createUserApiKey org billing', () => {
  let repo: IUserApiKeyRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = makeRepo() as unknown as IUserApiKeyRepository;
  });

  it('defaults to User billing when no billing target is given', async () => {
    const result = await createUserApiKey('user1', chatParams, { trust: TRUSTED, db: { userApiKeys: repo } });

    expect(result.billingOwnerType).toBe(CreditHolderType.User);
    expect(result.organizationId).toBeUndefined();
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ billingOwnerType: CreditHolderType.User, organizationId: undefined }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('persists an org billing target when both fields agree', async () => {
    const result = await createUserApiKey(
      'user1',
      { ...chatParams, billingOwnerType: CreditHolderType.Organization, organizationId: 'org1' },
      { trust: TRUSTED, db: { userApiKeys: repo } }
    );

    expect(result.billingOwnerType).toBe(CreditHolderType.Organization);
    expect(result.organizationId).toBe('org1');
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ billingOwnerType: CreditHolderType.Organization, organizationId: 'org1' }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('rejects Organization billing without an organizationId', async () => {
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, billingOwnerType: CreditHolderType.Organization },
        { trust: TRUSTED, db: { userApiKeys: repo } }
      )
    ).rejects.toThrow(/organizationId must be set/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects an organizationId without Organization billing', async () => {
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, organizationId: 'org1' },
        { trust: TRUSTED, db: { userApiKeys: repo } }
      )
    ).rejects.toThrow(/organizationId must be set/);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('rejects billing an API key to an agent', async () => {
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, billingOwnerType: CreditHolderType.Agent, organizationId: 'org1' },
        { trust: TRUSTED, db: { userApiKeys: repo } }
      )
    ).rejects.toThrow(/cannot be billed to an agent/);
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('userApiKeyService - createUserApiKey confined-scope mint guard', () => {
  let repo: IUserApiKeyRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = makeRepo() as unknown as IUserApiKeyRepository;
  });

  it('rejects a confined scope (overwatch-ingest:write) minted alongside an ordinary scope', async () => {
    // The runtime gate confines such a key anyway, so the ordinary scope is reach the
    // key would immediately lose - refuse it at mint instead of persisting the hole.
    await expect(
      createUserApiKey(
        'user1',
        {
          ...chatParams,
          scopes: [ApiKeyScope.OVERWATCH_INGEST_WRITE, ApiKeyScope.READ_NOTEBOOKS],
          productId: 'prod-1',
        },
        { trust: TRUSTED, db: { userApiKeys: repo } }
      )
    ).rejects.toThrow(/confined scope/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('allows a confined scope minted on its own', async () => {
    const result = await createUserApiKey(
      'user1',
      { ...chatParams, scopes: [ApiKeyScope.OVERWATCH_INGEST_WRITE], productId: 'prod-1' },
      { trust: TRUSTED, db: { userApiKeys: repo } }
    );

    expect(result.id).toBe('key-1');
    expect(repo.createIfUnderCap).toHaveBeenCalled();
  });

  it('mints functions:invoke with functions:author, the one pair of confined scopes that may share a key', async () => {
    const result = await createUserApiKey(
      'user1',
      { ...chatParams, scopes: [ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.FUNCTIONS_AUTHOR] },
      { trust: TRUSTED, db: { userApiKeys: repo } }
    );
    expect(result.id).toBe('key-1');
  });

  it.each([ApiKeyScope.WRITE_NOTEBOOKS, ApiKeyScope.WRITE_FILES, ApiKeyScope.SLACK_POST])(
    'refuses functions:author minted with %s',
    async second => {
      await expect(
        createUserApiKey(
          'user1',
          { ...chatParams, scopes: [ApiKeyScope.FUNCTIONS_AUTHOR, second] },
          { trust: TRUSTED, db: { userApiKeys: repo } }
        )
      ).rejects.toThrow(/confined scope/i);
      expect(repo.createIfUnderCap).not.toHaveBeenCalled();
    }
  );

  it.each([ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.AI_CHAT, ApiKeyScope.SLACK_POST, ApiKeyScope.ME_READ])(
    'refuses functions:invoke minted with %s',
    async second => {
      await expect(
        createUserApiKey(
          'user1',
          { ...chatParams, scopes: [ApiKeyScope.FUNCTIONS_INVOKE, second] },
          { trust: TRUSTED, db: { userApiKeys: repo } }
        )
      ).rejects.toThrow(/confined scope/i);
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.createIfUnderCap).not.toHaveBeenCalled();
    }
  );

  it('mints functions:invoke on its own', async () => {
    const result = await createUserApiKey(
      'user1',
      { ...chatParams, scopes: [ApiKeyScope.FUNCTIONS_INVOKE] },
      { trust: TRUSTED, db: { userApiKeys: repo } }
    );
    expect(result.id).toBe('key-1');
    expect(repo.createIfUnderCap).toHaveBeenCalled();
  });

  it('mints the functions scopes beside the chat scopes on an exchange key, and on no other key', async () => {
    const scopes = [
      ApiKeyScope.AI_GENERATE,
      ApiKeyScope.ME_READ,
      ApiKeyScope.FUNCTIONS_INVOKE,
      ApiKeyScope.FUNCTIONS_AUTHOR,
    ];
    const exchange = {
      name: 'AI (federated: App)',
      scopes,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      metadata: { oauthClientId: 'client-a' },
    };
    await createExchangeUserApiKey('user1', exchange, { trust: TRUSTED, db: { userApiKeys: repo } });
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ scopes }),
      MAX_ACTIVE_EXCHANGE_KEYS_PER_USER,
      'oauth-exchange'
    );

    await expect(
      createUserApiKey('user1', { ...chatParams, scopes }, { trust: TRUSTED, db: { userApiKeys: repo } })
    ).rejects.toThrow(/confined scope/i);
    for (const other of [ApiKeyScope.EMBED_CHAT, ApiKeyScope.SLACK_POST]) {
      await expect(
        createExchangeUserApiKey(
          'user1',
          { ...exchange, scopes: [ApiKeyScope.FUNCTIONS_INVOKE, other] },
          { trust: TRUSTED, db: { userApiKeys: repo } }
        )
      ).rejects.toThrow(/confined scope/i);
    }
    expect(repo.createIfUnderCap).toHaveBeenCalledTimes(1);
  });

  it('reports the confined-scope reason before the embed agentId requirement', async () => {
    // embed:chat + an ordinary scope with no agentId: the actionable error is the
    // single-scope rule, not the downstream missing agentId.
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, scopes: [ApiKeyScope.EMBED_CHAT, ApiKeyScope.READ_NOTEBOOKS] },
        { trust: TRUSTED, db: { userApiKeys: repo } }
      )
    ).rejects.toThrow(/confined scope/i);
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('userApiKeyService - createUserApiKey preauthorizedLakeIds', () => {
  let repo: IUserApiKeyRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = makeRepo() as unknown as IUserApiKeyRepository;
  });

  it('persists preauthorizedLakeIds without any existence or manage check at mint time', async () => {
    const result = await createUserApiKey(
      'user1',
      { ...chatParams, preauthorizedLakeIds: ['lake1', 'lake2'] },
      { trust: TRUSTED, db: { userApiKeys: repo } }
    );

    expect(result.preauthorizedLakeIds).toEqual(['lake1', 'lake2']);
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ preauthorizedLakeIds: ['lake1', 'lake2'] }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('leaves preauthorizedLakeIds undefined when not given', async () => {
    const result = await createUserApiKey('user1', chatParams, { trust: TRUSTED, db: { userApiKeys: repo } });

    expect(result.preauthorizedLakeIds).toBeUndefined();
  });

  it('rejects more than 25 pre-authorized lake ids', async () => {
    const ids = Array.from({ length: 26 }, (_, i) => `lake${i}`);
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, preauthorizedLakeIds: ids },
        { trust: TRUSTED, db: { userApiKeys: repo } }
      )
    ).rejects.toThrow();
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('userApiKeyService - createUserApiKey no escalation by minting', () => {
  let repo: IUserApiKeyRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = makeRepo() as unknown as IUserApiKeyRepository;
  });

  it('refuses an API-key caller minting a scope it does not hold', async () => {
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.WRITE_FILES] },
        { trust: TRUSTED, db: { userApiKeys: repo }, callerScopes: [ApiKeyScope.AI_CHAT] }
      )
    ).rejects.toThrow(/scopes the calling key does not have/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('does not treat admin:* as a superset of other scopes', async () => {
    await expect(
      createUserApiKey('user1', chatParams, {
        trust: TRUSTED,
        db: { userApiKeys: repo },
        callerScopes: [ApiKeyScope.ADMIN],
      })
    ).rejects.toThrow(/scopes the calling key does not have/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('denies every mint for a caller key with no scopes', async () => {
    await expect(
      createUserApiKey('user1', chatParams, { trust: TRUSTED, db: { userApiKeys: repo }, callerScopes: [] })
    ).rejects.toThrow(/scopes the calling key does not have/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('allows an API-key caller minting a subset of its own scopes', async () => {
    await createUserApiKey('user1', chatParams, {
      trust: TRUSTED,
      db: { userApiKeys: repo },
      callerScopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.WRITE_FILES],
    });
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: [ApiKeyScope.AI_CHAT] }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });

  it('leaves a browser/JWT caller (no callerScopes) unrestricted', async () => {
    await createUserApiKey(
      'user1',
      { ...chatParams, scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.WRITE_FILES] },
      { trust: TRUSTED, db: { userApiKeys: repo } }
    );
    expect(repo.createIfUnderCap).toHaveBeenCalled();
  });

  it('refuses a non-expiring child key when the caller key expires', async () => {
    await expect(
      createUserApiKey('user1', chatParams, {
        trust: TRUSTED,
        db: { userApiKeys: repo },
        callerExpiresAt: new Date('2027-01-01'),
      })
    ).rejects.toThrow(/outlives the calling key/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses a child key whose expiry is later than the caller key', async () => {
    await expect(
      createUserApiKey(
        'user1',
        { ...chatParams, expiresAt: new Date('2027-06-01') },
        { trust: TRUSTED, db: { userApiKeys: repo }, callerExpiresAt: new Date('2027-01-01') }
      )
    ).rejects.toThrow(/outlives the calling key/i);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('allows a child key whose expiry is on or before the caller key', async () => {
    await createUserApiKey(
      'user1',
      { ...chatParams, expiresAt: new Date('2027-01-01') },
      { trust: TRUSTED, db: { userApiKeys: repo }, callerExpiresAt: new Date('2027-01-01') }
    );
    expect(repo.createIfUnderCap).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: new Date('2027-01-01') }),
      MAX_ACTIVE_KEYS_PER_USER,
      'standard'
    );
  });
});

describe('createUserApiKey - contributed scopes', () => {
  let repo: ReturnType<typeof makeRepo>;
  const params = (scopes: string[]) => ({ name: 'k', scopes, metadata: { createdFrom: 'dashboard' as const } });
  const isKnownScope = (value: string) => value === 'acme:read' || Object.values<string>(ApiKeyScope).includes(value);

  beforeEach(() => {
    repo = makeRepo();
  });

  it('rejects a scope outside the built-in set when no predicate is injected', async () => {
    await expect(
      createUserApiKey('user1', params(['acme:read']), { db: { userApiKeys: repo as any, agents: {} as any } })
    ).rejects.toThrow(/Unknown API key scope/);
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();
  });

  it('mints a scope the injected predicate knows, alongside a built-in one', async () => {
    const result = await createUserApiKey('user1', params(['acme:read', ApiKeyScope.READ_NOTEBOOKS]), {
      trust: TRUSTED,
      db: { userApiKeys: repo as any, agents: {} as any },
      isKnownScope,
    });

    expect(result.scopes).toEqual(['acme:read', ApiKeyScope.READ_NOTEBOOKS]);
  });

  it.each([['Acme:read'], [''], ['acme']])(
    'rejects the malformed scope %j even when the predicate accepts it',
    async scope => {
      await expect(
        createUserApiKey('user1', params([scope]), {
          db: { userApiKeys: repo as any, agents: {} as any },
          isKnownScope: value => value === scope || isKnownScope(value),
        })
      ).rejects.toThrow(/Unknown API key scope/);
    }
  );

  it('still refuses to mix a contributed scope with a confined one', async () => {
    await expect(
      createUserApiKey('user1', params(['acme:read', ApiKeyScope.CC_BRIDGE]), {
        db: { userApiKeys: repo as any, agents: {} as any },
        isKnownScope,
      })
    ).rejects.toThrow(/must be the only scope/i);
  });

  it('keeps the no-escalation rule for a contributed scope', async () => {
    await expect(
      createUserApiKey('user1', params(['acme:read']), {
        db: { userApiKeys: repo as any, agents: {} as any },
        isKnownScope,
        callerScopes: [ApiKeyScope.READ_NOTEBOOKS],
      })
    ).rejects.toThrow(/calling key does not have/);
  });
});

describe('API-key creation metric', () => {
  it.each(['missing', 'email_unverified'] as const)('does not count a trust-rejected mint (%s)', async rejection => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const repo = makeRepo();
    await expect(
      createUserApiKey('user-1', baseParams, {
        db: { userApiKeys: repo as unknown as IUserApiKeyRepository, agents: { findById: vi.fn() } },
        ...(rejection === 'email_unverified'
          ? { trust: { status: 'untrusted', reason: 'email_unverified' } as const }
          : {}),
      })
    ).rejects.toThrow(rejection === 'missing' ? /requires a trust assessment/ : /Verify your email/);
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['dashboard', 'cli', 'api', 'bridge', 'overwatch-admin'] as const)(
    'emits exactly one data-minimal event after a successful %s mint',
    async createdFrom => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const repo = makeRepo();
      await createUserApiKey(
        'sys-1',
        { ...baseParams, metadata: { createdFrom } },
        {
          db: { userApiKeys: repo as unknown as IUserApiKeyRepository, agents: { findById: vi.fn() } },
          systemUserId: 'sys-1',
        }
      );
      expect(info).toHaveBeenCalledTimes(1);
      // The exact message is matched by a CloudWatch metric filter; the only metadata is owner id and source.
      expect(JSON.parse(String(info.mock.calls[0][0]))).toEqual({
        severity: 'info',
        message: 'user-api-key-created',
        userId: 'sys-1',
        createdFrom,
      });
    }
  );

  it('counts exchange mints too', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const repo = makeRepo();
    await createExchangeUserApiKey(
      'sys-1',
      {
        ...baseParams,
        expiresAt: new Date(Date.now() + 60_000),
        metadata: { oauthClientId: 'client', clientIP: '203.0.113.7', userAgent: 'agent' },
      },
      {
        db: { userApiKeys: repo as unknown as IUserApiKeyRepository, agents: { findById: vi.fn() } },
        systemUserId: 'sys-1',
      }
    );
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(info.mock.calls[0][0]))).toEqual({
      severity: 'info',
      message: 'user-api-key-created',
      userId: 'sys-1',
      createdFrom: 'oauth-exchange',
    });
  });

  it.each(['at_cap', 'write_failed'] as const)('does not count a rejected mint (%s)', async failure => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const createIfUnderCap =
      failure === 'at_cap' ? vi.fn().mockResolvedValue('at_cap') : vi.fn().mockRejectedValue(new Error('write failed'));
    const repo = makeRepo({ createIfUnderCap });
    await expect(
      createUserApiKey('user-1', baseParams, {
        trust: TRUSTED,
        db: { userApiKeys: repo as unknown as IUserApiKeyRepository, agents: { findById: vi.fn() } },
      })
    ).rejects.toThrow(failure === 'at_cap' ? /Maximum 10 active API keys/ : /write failed/);
    expect(createIfUnderCap).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });
});

describe('createUserApiKey - org-owned keys', () => {
  const orgOwnedParams = {
    name: 'org-key',
    scopes: [ApiKeyScope.AI_GENERATE],
    metadata: { createdFrom: 'dashboard' as const },
    orgOwned: { createdByUserId: 'creator-1' },
  };

  it('persists the creating member on an org-billed key', async () => {
    const repo = makeRepo();
    const result = await createUserApiKey(
      'sa-1',
      { ...orgOwnedParams, billingOwnerType: CreditHolderType.Organization, organizationId: 'org-1' },
      { trust: TRUSTED, db: { userApiKeys: repo as unknown as IUserApiKeyRepository } }
    );

    expect(repo.createIfUnderCap.mock.calls[0][0]).toEqual(
      expect.objectContaining({ userId: 'sa-1', orgOwned: { createdByUserId: 'creator-1' }, organizationId: 'org-1' })
    );
    expect(result.orgOwned).toEqual({ createdByUserId: 'creator-1' });
  });

  it('names the per-organization cap when an org-owned mint is at the cap', async () => {
    const repo = makeRepo({ createIfUnderCap: vi.fn().mockResolvedValue('at_cap') });
    const error = await createUserApiKey(
      'sa-1',
      { ...orgOwnedParams, billingOwnerType: CreditHolderType.Organization, organizationId: 'org-1' },
      { trust: TRUSTED, db: { userApiKeys: repo as unknown as IUserApiKeyRepository } }
    ).catch((e: unknown) => e as BadRequestError);

    expect(repo.createIfUnderCap).toHaveBeenCalledWith(expect.anything(), MAX_ACTIVE_KEYS_PER_USER, 'standard');
    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as BadRequestError).message).toBe(
      `Maximum ${MAX_ACTIVE_KEYS_PER_USER} active API keys allowed per organization`
    );
    expect((error as BadRequestError).additionalInfo).toEqual({ errorCode: API_KEY_USER_CAP_ERROR_CODE });
  });

  it('keeps the per-user cap wording for a personal key billed to an org', async () => {
    const repo = makeRepo({ createIfUnderCap: vi.fn().mockResolvedValue('at_cap') });
    const error = await createUserApiKey(
      'user-1',
      {
        name: 'personal',
        scopes: [ApiKeyScope.AI_GENERATE],
        metadata: { createdFrom: 'dashboard' as const },
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'org-1',
      },
      { trust: TRUSTED, db: { userApiKeys: repo as unknown as IUserApiKeyRepository } }
    ).catch((e: unknown) => e as BadRequestError);

    expect((error as BadRequestError).message).toBe(
      `Maximum ${MAX_ACTIVE_KEYS_PER_USER} active API keys allowed per user`
    );
  });

  it('refuses an org-owned key that does not bill its organization', async () => {
    await expect(
      createUserApiKey('sa-1', orgOwnedParams, {
        trust: TRUSTED,
        db: { userApiKeys: makeRepo() as unknown as IUserApiKeyRepository },
      })
    ).rejects.toThrow(BadRequestError);
  });
});

describe('createUserApiKey - MCP key', () => {
  const mcpParams = {
    name: 'mcp',
    scopes: [ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS],
    metadata: { createdFrom: 'dashboard' as const },
    explicitScopeOnly: true as const,
  };
  const adapters = (repo: ReturnType<typeof makeRepo>, extra: Record<string, unknown> = {}) =>
    ({ trust: TRUSTED, db: { userApiKeys: repo }, systemUserId: 'sys-1', ...extra }) as unknown as Parameters<
      typeof createUserApiKey
    >[2];
  const mint = (params: Record<string, unknown>, extra?: Record<string, unknown>) => {
    const repo = makeRepo();
    return { repo, result: createUserApiKey('user-1', { ...mcpParams, ...params } as never, adapters(repo, extra)) };
  };

  it('persists the flag, a private ceiling and a 180-day expiry by default', async () => {
    const { repo, result } = mint({});
    await result;
    const doc = repo.createIfUnderCap.mock.calls[0][0];
    expect(doc.explicitScopeOnly).toBe(true);
    expect(doc.exposureCeiling).toBe('private');
    const days = (doc.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(179.9);
    expect(days).toBeLessThanOrEqual(180);
  });

  it('keeps a ceiling and an expiry the minter set', async () => {
    const expiresAt = new Date(Date.now() + 30 * 86_400_000);
    const { repo, result } = mint({ exposureCeiling: 'organization', expiresAt });
    await result;
    const doc = repo.createIfUnderCap.mock.calls[0][0];
    expect(doc.exposureCeiling).toBe('organization');
    expect(doc.expiresAt).toBe(expiresAt);
  });

  it('defaults an MCP key to the MCP rate limits and keeps one the minter set', async () => {
    const minted = mint({});
    await minted.result;
    expect(minted.repo.createIfUnderCap.mock.calls[0][0].rateLimit).toEqual({
      requestsPerMinute: 240,
      requestsPerDay: 5000,
    });

    const own = { requestsPerMinute: 10, requestsPerDay: 100 };
    const custom = mint({ rateLimit: own });
    await custom.result;
    expect(custom.repo.createIfUnderCap.mock.calls[0][0].rateLimit).toEqual(own);
  });

  it.each([
    [{}, { requestsPerMinute: 240, requestsPerDay: 5000 }],
    [{ requestsPerMinute: 500 }, { requestsPerMinute: 500, requestsPerDay: 5000 }],
    [{ requestsPerDay: 9000 }, { requestsPerMinute: 240, requestsPerDay: 9000 }],
  ])('fills the ceilings a partial rate limit %j leaves out from the MCP defaults', async (rateLimit, expected) => {
    const { repo, result } = mint({ rateLimit });
    await result;
    expect(repo.createIfUnderCap.mock.calls[0][0].rateLimit).toEqual(expected);
  });

  it('lets the functions scopes sit beside the ordinary ones', async () => {
    const { result } = mint({
      scopes: [ApiKeyScope.ME_READ, ApiKeyScope.FUNCTIONS_INVOKE, ApiKeyScope.FUNCTIONS_AUTHOR],
    });
    await expect(result).resolves.toBeDefined();
  });

  it('lets the opt-in AI scopes sit beside the ordinary ones', async () => {
    const { result } = mint({ scopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE] });
    await expect(result).resolves.toBeDefined();
  });

  it.each([...MCP_FORBIDDEN_API_KEY_SCOPES, ApiKeyScope.AI_DECIDE])('refuses %s, naming it', async scope => {
    const { result } = mint({ scopes: [ApiKeyScope.ME_READ, scope] });
    await expect(result).rejects.toThrow(scope);
  });

  it('refuses the email campaign scope, alone or mixed', async () => {
    for (const scopes of [
      [ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
      [ApiKeyScope.ME_READ, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
    ]) {
      await expect(mint({ scopes }).result).rejects.toThrow('An MCP key cannot hold email-campaigns:write');
    }
  });

  it('refuses a key with no scopes, before the MCP rules run', async () => {
    await expect(mint({ scopes: [] }).result).rejects.toThrow('scopes: Too small: expected array to have >=1 items');
  });

  it('refuses a ceiling without the flag', async () => {
    const { result } = mint({ explicitScopeOnly: undefined, exposureCeiling: 'public' });
    await expect(result).rejects.toThrow('exposureCeiling requires an MCP key');
  });

  it('refuses an MCP key from an API-key caller', async () => {
    const { result } = mint({}, { callerScopes: [ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS] });
    await expect(result).rejects.toThrow('signed-in session');
  });

  it.each([
    ['org-owned', { orgOwned: { createdByUserId: 'u' } }],
    ['product-bound', { productId: 'p' }],
    ['agent-bound', { agentId: 'a' }],
  ])('refuses an %s MCP key', async (_label, extra) => {
    await expect(mint(extra).result).rejects.toThrow('cannot be org-owned');
  });

  it.each([
    { billingOwnerType: CreditHolderType.Organization, organizationId: 'org-1' },
    { billingOwnerType: CreditHolderType.Organization },
    { organizationId: 'org-1' },
  ])('refuses an organization-billed MCP mint before either persistence path: %j', async extra => {
    const { repo, result } = mint(extra);
    await expect(result).rejects.toThrow('An MCP key must use personal billing');
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('refuses an oauth-exchange MCP key', async () => {
    const { result } = mint({ metadata: { createdFrom: 'oauth-exchange' } });
    await expect(result).rejects.toThrow('oauth-exchange keys are minted only');
  });

  it('leaves an ordinary key without the fields', async () => {
    const repo = makeRepo();
    await createUserApiKey(
      'user-1',
      { name: 'k', scopes: [ApiKeyScope.ME_READ], metadata: { createdFrom: 'dashboard' } },
      adapters(repo)
    );
    const doc = repo.createIfUnderCap.mock.calls[0][0];
    expect(doc).not.toHaveProperty('explicitScopeOnly');
    expect(doc.expiresAt).toBeUndefined();
    expect(doc.rateLimit).toEqual(API_KEY_RATE_LIMIT_DEFAULTS);
  });

  it.each([
    [{}, { requestsPerMinute: 60, requestsPerDay: 1000 }],
    [{ requestsPerMinute: 500 }, { requestsPerMinute: 500, requestsPerDay: 1000 }],
  ])('fills an ordinary key partial rate limit %j from the generic defaults', async (rateLimit, expected) => {
    const repo = makeRepo();
    await createUserApiKey(
      'user-1',
      { name: 'k', scopes: [ApiKeyScope.ME_READ], metadata: { createdFrom: 'dashboard' }, rateLimit },
      adapters(repo)
    );
    expect(repo.createIfUnderCap.mock.calls[0][0].rateLimit).toEqual(expected);
  });
});
