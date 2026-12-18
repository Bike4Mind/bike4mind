import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  MCP_CONNECTION_LIMITS,
  MCP_CONNECTION_SECRET_PATHS,
  McpConnectionCapError,
  McpConnectionProtectedFieldError,
  McpConnectionSlugConflictError,
  McpToolVersionConflictError,
  PLATFORM_MCP_OWNER,
  toMcpConnectionPublic,
  type IMcpConnectionDocument,
  type IMcpConnectionTool,
} from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import {
  McpConnection,
  MCP_REFRESH_LEASE_TTL_MS,
  mcpConnectionRepository,
  measureStoredMcpToolsBytes,
} from './McpConnectionModel';

type CreateInput = Omit<IMcpConnectionDocument, 'id' | 'createdAt' | 'updatedAt'>;

const baseConnection = (overrides: Partial<CreateInput> = {}): CreateInput => ({
  ownerType: 'user',
  ownerKey: 'user-1',
  userId: 'user-1',
  slug: 'linear',
  displayName: 'Linear',
  urlEnc: 'enc:url',
  displayUrl: 'https://mcp.linear.app/mcp',
  urlHost: 'mcp.linear.app',
  transport: 'auto',
  auth: {
    kind: 'oauth',
    oauth: {
      resource: 'https://mcp.linear.app/mcp',
      issuer: 'https://linear.app',
      authorizationServerUrl: 'https://linear.app',
      scopes: ['read'],
      clientMode: 'dcr',
      accessTokenEnc: 'enc:access',
      refreshTokenEnc: 'enc:refresh',
      manualClientIdEnc: 'enc:client-id',
      manualClientSecretEnc: 'enc:client-secret',
    },
  },
  status: 'connected',
  tools: [],
  enabled: true,
  ...overrides,
});

const apiKeyConnection = (overrides: Partial<CreateInput> = {}): CreateInput =>
  baseConnection({
    slug: 'airtable',
    urlEnc: 'enc:url-airtable',
    displayUrl: 'https://mcp.airtable.com/mcp',
    urlHost: 'mcp.airtable.com',
    auth: {
      kind: 'api_key',
      apiKey: { headerName: 'Authorization', scheme: 'Bearer', valueEnc: 'enc:key', last4: 'abcd' },
    },
    ...overrides,
  });

/** An org-published definition: owned by the org, created by an admin, carrying no credentials. */
const orgDefinition = (overrides: Partial<CreateInput> = {}): CreateInput =>
  baseConnection({
    ownerType: 'org',
    ownerKey: 'org-1',
    organizationId: 'org-1',
    userId: 'admin-1',
    auth: {
      kind: 'oauth',
      oauth: {
        resource: 'https://mcp.linear.app/mcp',
        issuer: 'https://linear.app',
        authorizationServerUrl: 'https://linear.app',
        scopes: ['read'],
        clientMode: 'dcr',
      },
    },
    status: 'pending_auth',
    ...overrides,
  });

const tool = (name: string, overrides: Partial<IMcpConnectionTool> = {}): IMcpConnectionTool => ({
  name,
  description: `${name} tool`,
  descriptionRawHash: `h-${name}`,
  inputSchema: { type: 'object' },
  enabled: false,
  approval: 'default',
  state: 'pending_review',
  firstSeenAt: new Date(),
  ...overrides,
});

const OWNER = { ownerType: 'user' as const, ownerKey: 'user-1' };
const OTHER_USER_OWNER = { ownerType: 'user' as const, ownerKey: 'user-2' };
const ORG_OWNER = { ownerType: 'org' as const, ownerKey: 'org-1' };

function secretValues(doc: unknown): unknown[] {
  return MCP_CONNECTION_SECRET_PATHS.map(path =>
    path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], doc)
  ).filter(v => v !== undefined);
}

describe('McpConnectionModel', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await createMongoServer();
    await mongoose.connect(mongoServer.getUri());
    await McpConnection.init();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  afterEach(async () => {
    await McpConnection.deleteMany({});
  });

  it('preserves empty schema objects through create, discovery and every full read', async () => {
    const inputSchema = { type: 'object', properties: {}, $defs: { empty: { default: {} } } };
    const created = await mcpConnectionRepository.create(
      apiKeyConnection({
        tools: [tool('noop', { inputSchema })],
      })
    );
    expect(created.tools[0]?.inputSchema).toEqual(inputSchema);
    const discovered = await mcpConnectionRepository.updateDiscovery(created.id, {
      tools: [tool('noop', { inputSchema })],
      fingerprint: 'empty-schema',
      expectedFingerprint: null,
      expectedRevision: 0,
    });
    const reads = [
      discovered,
      await mcpConnectionRepository.findById(created.id),
      await mcpConnectionRepository.findByIdForOwner(created.id, OWNER),
      await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER),
      ...(await mcpConnectionRepository.listForUser('user-1')),
    ];
    for (const read of reads) expect(read?.tools[0]?.inputSchema).toEqual(inputSchema);
  });

  it('refuses a failure status from an API key that has since been rotated', async () => {
    const created = await mcpConnectionRepository.create(apiKeyConnection());
    await mcpConnectionRepository.setApiKey(created.id, OWNER, {
      headerName: 'Authorization',
      scheme: 'Bearer',
      valueEnc: 'enc:new',
      last4: '****',
    });
    const failure = { code: 'auth_required' as const, message: 'Old key rejected' };
    expect(await mcpConnectionRepository.setStatus(created.id, 'needs_reconnect', failure, 'enc:key')).toBeNull();
    expect((await mcpConnectionRepository.findByIdForOwner(created.id, OWNER))?.status).toBe('connected');
    expect(await mcpConnectionRepository.setStatus(created.id, 'needs_reconnect', failure, 'enc:new')).toMatchObject({
      status: 'needs_reconnect',
      lastError: failure,
    });
  });

  describe('indexes', () => {
    it('declares the design indexes by name', async () => {
      const indexes = await McpConnection.collection.indexes();
      const byName = new Map(indexes.map(i => [i.name, i]));
      expect(byName.get('mcpconn_owner_slug')).toMatchObject({
        key: { ownerType: 1, ownerKey: 1, slug: 1 },
        unique: true,
      });
      expect(byName.get('mcpconn_user_enabled')?.key).toEqual({ userId: 1, enabled: 1 });
      expect(byName.get('mcpconn_org_owner_type')?.key).toEqual({ organizationId: 1, ownerType: 1 });
      expect(byName.get('mcpconn_url_host')?.key).toEqual({ urlHost: 1 });
      expect(byName.get('mcpconn_definition')).toMatchObject({ key: { definitionId: 1 }, sparse: true });
    });

    it('rejects a duplicate slug for the same owner', async () => {
      await mcpConnectionRepository.create(baseConnection());
      await expect(mcpConnectionRepository.create(baseConnection({ displayName: 'Again' }))).rejects.toThrow(
        McpConnectionSlugConflictError
      );
    });

    it('stores the URL host lowercase and without a trailing dot', async () => {
      const created = await mcpConnectionRepository.create(baseConnection({ urlHost: ' MCP.Linear.APP. ' }));
      expect(created.urlHost).toBe('mcp.linear.app');
    });

    it('refuses a reserved slug at the schema level', async () => {
      await expect(mcpConnectionRepository.create(baseConnection({ slug: 'github' }))).rejects.toThrow();
    });

    it('refuses a slug outside the grammar at the schema level', async () => {
      await expect(mcpConnectionRepository.create(baseConnection({ slug: 'bad__slug' }))).rejects.toThrow(/slug/);
      await expect(mcpConnectionRepository.create(baseConnection({ slug: 'trailing_' }))).rejects.toThrow(/slug/);
    });

    it('allows the same slug for a different owner or owner type', async () => {
      await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.create(baseConnection({ ownerKey: 'user-2', userId: 'user-2' }));
      await mcpConnectionRepository.create(orgDefinition({ slug: 'linear' }));
      // An org whose id happens to equal a user's id still has its own slug namespace.
      await mcpConnectionRepository.create(
        orgDefinition({ slug: 'linear', ownerKey: 'user-1', organizationId: 'user-1' })
      );
      expect(await McpConnection.countDocuments({ slug: 'linear' })).toBe(4);
    });
  });

  describe('secret handling', () => {
    it('stores the ciphertext but leaves it out of every default read', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const createdKey = await mcpConnectionRepository.create(apiKeyConnection());

      expect(secretValues(created)).toEqual([]);
      expect(secretValues(createdKey)).toEqual([]);
      expect(createdKey.auth.apiKey?.last4).toBe('abcd');

      const reads = [
        await mcpConnectionRepository.findById(created.id),
        await mcpConnectionRepository.findByIdForOwner(created.id, { ownerType: 'user', ownerKey: 'user-1' }),
        ...(await mcpConnectionRepository.listForUser('user-1')),
        ...(await mcpConnectionRepository.listAllForUser('user-1')),
        ...(await mcpConnectionRepository.findByUrlHost('mcp.linear.app')),
        await mcpConnectionRepository.setStatus(created.id, 'error', { code: 'timeout', message: 'slow' }),
        await mcpConnectionRepository.updateDiscovery(created.id, {
          tools: [],
          fingerprint: 'fp',
          expectedFingerprint: null,
          expectedRevision: 0,
        }),
        await mcpConnectionRepository.rename(created.id, OWNER, 'Renamed'),
        await mcpConnectionRepository.setEnabled(created.id, OWNER, true),
        await mcpConnectionRepository.setToolSettings(created.id, OWNER, []),
      ];
      for (const doc of reads) {
        expect(doc).not.toBeNull();
        expect(secretValues(doc)).toEqual([]);
      }
    });

    it('returns every secret from the credential read', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.urlEnc).toBe('enc:url');
      expect(withCreds?.auth.oauth).toMatchObject({
        accessTokenEnc: 'enc:access',
        refreshTokenEnc: 'enc:refresh',
        manualClientIdEnc: 'enc:client-id',
        manualClientSecretEnc: 'enc:client-secret',
      });

      const key = await mcpConnectionRepository.create(apiKeyConnection());
      expect((await mcpConnectionRepository.findByIdWithCredentials(key.id, OWNER))?.auth.apiKey?.valueEnc).toBe(
        'enc:key'
      );
    });

    it('a default read reports token presence and the key tail in the public view', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const view = toMcpConnectionPublic((await mcpConnectionRepository.findByIdForOwner(created.id, OWNER))!);
      expect(view.auth.oauth).toMatchObject({ hasAccessToken: true, hasRefreshToken: true });

      const fresh = await mcpConnectionRepository.create(
        baseConnection({
          slug: 'fresh',
          status: 'pending_auth',
          auth: {
            kind: 'oauth',
            oauth: { ...baseConnection().auth.oauth!, accessTokenEnc: undefined, refreshTokenEnc: undefined },
          },
        })
      );
      const before = toMcpConnectionPublic((await mcpConnectionRepository.findByIdForOwner(fresh.id, OWNER))!);
      expect(before.auth.oauth).toMatchObject({ hasAccessToken: false, hasRefreshToken: false });

      await mcpConnectionRepository.setInitialOAuthTokens(fresh.id, OWNER, { accessTokenEnc: 'enc:a' });
      const accessOnly = toMcpConnectionPublic((await mcpConnectionRepository.findByIdForOwner(fresh.id, OWNER))!);
      expect(accessOnly.auth.oauth).toMatchObject({ hasAccessToken: true, hasRefreshToken: false });

      await mcpConnectionRepository.acquireRefreshLease(fresh.id, OWNER, 'h');
      await mcpConnectionRepository.completeRefresh(fresh.id, 'h', {
        accessTokenEnc: 'enc:b',
        refreshTokenEnc: 'enc:r',
      });
      const refreshed = toMcpConnectionPublic(
        (await mcpConnectionRepository.listAllForUser('user-1')).find(c => c.slug === 'fresh')!
      );
      expect(refreshed.auth.oauth).toMatchObject({ hasAccessToken: true, hasRefreshToken: true });

      const key = await mcpConnectionRepository.create(apiKeyConnection());
      const keyView = toMcpConnectionPublic((await mcpConnectionRepository.findByIdForOwner(key.id, OWNER))!);
      expect(keyView.auth.apiKey).toEqual({ headerName: 'Authorization', scheme: 'Bearer', last4: 'abcd' });
    });

    it('clearOAuthTokens drops the tokens, markers and lease for the owner only', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'h');
      expect(
        await mcpConnectionRepository.clearOAuthTokens(created.id, { ownerType: 'user', ownerKey: 'user-2' })
      ).toBeNull();

      const cleared = await mcpConnectionRepository.clearOAuthTokens(created.id, OWNER);
      expect(cleared?.refreshLease).toBeUndefined();
      expect(toMcpConnectionPublic(cleared!).auth.oauth).toMatchObject({
        hasAccessToken: false,
        hasRefreshToken: false,
      });
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth?.accessTokenEnc).toBeUndefined();
      expect(withCreds?.auth.oauth?.refreshTokenEnc).toBeUndefined();
      expect(withCreds?.auth.oauth?.manualClientIdEnc).toBe('enc:client-id');
    });

    it.each(['connected', 'error', 'needs_reconnect'] as const)(
      'clearOAuthTokens from %s leaves the connection pending_auth with no lastError, listed but not offered',
      async status => {
        const created = await mcpConnectionRepository.create(
          baseConnection({ status, lastError: { code: 'timeout', message: 'slow', at: new Date() } })
        );
        const cleared = await mcpConnectionRepository.clearOAuthTokens(created.id, OWNER);
        expect(cleared?.status).toBe('pending_auth');
        expect(cleared?.lastError).toBeUndefined();
        expect(await mcpConnectionRepository.listForUser('user-1')).toEqual([]);
        expect((await mcpConnectionRepository.listAllForUser('user-1')).map(c => c.id)).toEqual([created.id]);
      }
    );

    it('setStatus(connected) does not re-offer an OAuth connection whose tokens were cleared', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.clearOAuthTokens(created.id, OWNER);
      expect(await mcpConnectionRepository.setStatus(created.id, 'connected')).toBeNull();
      expect(await mcpConnectionRepository.listForUser('user-1')).toEqual([]);

      const key = await mcpConnectionRepository.create(apiKeyConnection({ status: 'pending_auth' }));
      expect(await mcpConnectionRepository.setStatus(key.id, 'connected')).toMatchObject({ status: 'connected' });
    });

    it('a failure status and a pending challenge are pinned to the access token the call went out on', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.setInitialOAuthTokens(created.id, OWNER, { accessTokenEnc: 'enc:new' });
      const failure = { code: 'auth_required', message: 'rejected' };
      expect(
        await mcpConnectionRepository.setStatus(created.id, 'needs_reconnect', failure, undefined, 'enc:old')
      ).toBeNull();
      expect(await mcpConnectionRepository.setPendingAuth(created.id, { message: 'sign in' }, 'enc:old')).toBeNull();
      expect(
        await mcpConnectionRepository.setStatus(created.id, 'needs_reconnect', failure, undefined, 'enc:new')
      ).toMatchObject({ status: 'needs_reconnect' });
    });

    it('still requires the URL and API key ciphertext on write', async () => {
      await expect(mcpConnectionRepository.create(baseConnection({ urlEnc: undefined }))).rejects.toThrow(/urlEnc/);
      await expect(
        mcpConnectionRepository.create(
          apiKeyConnection({ auth: { kind: 'api_key', apiKey: { headerName: 'Authorization', last4: 'abcd' } } })
        )
      ).rejects.toThrow(/valueEnc/);
    });

    it("the credential read refuses another owner's id", async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      expect(
        await mcpConnectionRepository.findByIdWithCredentials(created.id, { ownerType: 'user', ownerKey: 'user-2' })
      ).toBeNull();
      expect(
        await mcpConnectionRepository.findByIdWithCredentials(created.id, { ownerType: 'org', ownerKey: 'user-1' })
      ).toBeNull();
      expect(await mcpConnectionRepository.findByIdWithCredentials('not-an-id', OWNER)).toBeNull();
    });

    it('the public projection carries no ciphertext even from a credential read', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      const view = toMcpConnectionPublic(withCreds!);

      expect(JSON.stringify(view)).not.toMatch(/enc:/);
      expect(view).not.toHaveProperty('urlEnc');
      expect(view.displayUrl).toBe('https://mcp.linear.app/mcp');
      expect(view.auth.oauth).toMatchObject({ hasAccessToken: true, hasRefreshToken: true });
      expect(view).not.toHaveProperty('refreshLease');
    });
  });

  describe('owner consistency', () => {
    it.each([
      ['a user connection whose ownerKey is not its userId', baseConnection({ ownerKey: 'user-2' })],
      ['an org definition without organizationId', orgDefinition({ organizationId: undefined })],
      ['an org definition whose ownerKey is not its organizationId', orgDefinition({ ownerKey: 'org-2' })],
      [
        'an org definition carrying an access token',
        baseConnection({ ownerType: 'org', ownerKey: 'org-1', organizationId: 'org-1' }),
      ],
      [
        'an org definition carrying an API key',
        apiKeyConnection({ ownerType: 'org', ownerKey: 'org-1', organizationId: 'org-1' }),
      ],
      [
        'an org definition holding a refresh lease',
        orgDefinition({ refreshLease: { holder: 'h', until: new Date(Date.now() + 1000) } }),
      ],
    ])('refuses %s, in create and in schema validation', async (_label, input) => {
      await expect(mcpConnectionRepository.create(input)).rejects.toThrow(/ownerKey|org definition/);
      await expect(new McpConnection(input).validate()).rejects.toThrow(/ownerKey|org definition/);
    });

    it('never writes tokens or a lease onto an org definition', async () => {
      const def = await mcpConnectionRepository.create(orgDefinition());
      expect(
        await mcpConnectionRepository.setInitialOAuthTokens(def.id, ORG_OWNER, { accessTokenEnc: 'enc:x' })
      ).toBeNull();
      expect(await mcpConnectionRepository.acquireRefreshLease(def.id, ORG_OWNER, 'h')).toEqual({
        outcome: 'not_found',
      });
      const raw = await McpConnection.collection.findOne({ _id: new mongoose.Types.ObjectId(def.id) });
      expect(raw?.auth?.oauth?.accessTokenEnc).toBeUndefined();
      expect(raw?.refreshLease).toBeUndefined();
    });
  });

  describe('generic writers', () => {
    it('writing back a default read cannot drop the stored secrets', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const read = await mcpConnectionRepository.findById(created.id);

      await expect(mcpConnectionRepository.update({ ...read!, displayName: 'Edited' })).rejects.toThrow(
        McpConnectionProtectedFieldError
      );
      await expect(mcpConnectionRepository.updateGuarded({ ...read!, displayName: 'Edited' })).rejects.toThrow(
        McpConnectionProtectedFieldError
      );

      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth).toMatchObject({ accessTokenEnc: 'enc:access', refreshTokenEnc: 'enc:refresh' });
      expect(withCreds?.displayName).toBe('Linear');
    });

    it('refuses protected fields as dotted paths, in updateMany and in the unset option', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());

      await expect(
        mcpConnectionRepository.update({ id: created.id, 'auth.oauth.accessTokenEnc': 'enc:forged' })
      ).rejects.toThrow(McpConnectionProtectedFieldError);
      await expect(mcpConnectionRepository.update({ id: created.id, ownerKey: 'user-2' })).rejects.toThrow(
        McpConnectionProtectedFieldError
      );
      await expect(
        mcpConnectionRepository.update({ id: created.id, displayName: 'x' }, { unset: ['refreshLease'] })
      ).rejects.toThrow(McpConnectionProtectedFieldError);
      await expect(mcpConnectionRepository.updateMany({}, { auth: { kind: 'none' } })).rejects.toThrow(
        McpConnectionProtectedFieldError
      );
    });

    it('refuses the URL fields, which only move together', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());

      for (const patch of [
        { urlEnc: 'enc:other-url' },
        { urlHost: 'other.example.com' },
        { displayUrl: 'https://x' },
      ]) {
        await expect(mcpConnectionRepository.update({ id: created.id, ...patch })).rejects.toThrow(
          McpConnectionProtectedFieldError
        );
      }
      expect((await mcpConnectionRepository.findById(created.id))?.urlHost).toBe('mcp.linear.app');
    });

    it('runs the schema validators, so a generic write cannot store what create refuses', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());

      for (const slug of ['bad__x', 'bad_', 'github']) {
        await expect(mcpConnectionRepository.update({ id: created.id, slug })).rejects.toThrow(
          mongoose.Error.ValidationError
        );
      }
      await expect(
        mcpConnectionRepository.update({ id: created.id, status: 'bogus' as IMcpConnectionDocument['status'] })
      ).rejects.toThrow(mongoose.Error.ValidationError);
      await expect(mcpConnectionRepository.updateMany({ _id: created.id }, { slug: 'bad__x' })).rejects.toThrow(
        mongoose.Error.ValidationError
      );
      expect((await mcpConnectionRepository.findById(created.id))?.slug).toBe('linear');
    });

    it('still writes unprotected fields', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const updated = await mcpConnectionRepository.update({ id: created.id, displayName: 'Edited' });
      expect(updated?.displayName).toBe('Edited');
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth?.accessTokenEnc).toBe('enc:access');
    });

    it('maps a duplicate owner+slug to McpConnectionSlugConflictError in update and updateGuarded', async () => {
      await mcpConnectionRepository.create(apiKeyConnection());
      const created = await mcpConnectionRepository.create(baseConnection());

      await expect(mcpConnectionRepository.update({ id: created.id, slug: 'airtable' })).rejects.toThrow(
        McpConnectionSlugConflictError
      );
      await expect(mcpConnectionRepository.updateGuarded({ id: created.id, slug: 'airtable' })).rejects.toThrow(
        McpConnectionSlugConflictError
      );
      expect((await mcpConnectionRepository.findById(created.id))?.slug).toBe('linear');
    });
  });

  describe('queries', () => {
    it('listForUser returns only enabled, connected, user-owned connections', async () => {
      await mcpConnectionRepository.create(baseConnection({ slug: 'ok' }));
      await mcpConnectionRepository.create(baseConnection({ slug: 'off', enabled: false }));
      await mcpConnectionRepository.create(baseConnection({ slug: 'stale', status: 'needs_reconnect' }));
      await mcpConnectionRepository.create(orgDefinition({ slug: 'orgdef' }));

      const hot = await mcpConnectionRepository.listForUser('user-1');
      expect(hot.map(c => c.slug)).toEqual(['ok']);
      expect((await mcpConnectionRepository.listAllForUser('user-1')).map(c => c.slug).sort()).toEqual([
        'off',
        'ok',
        'stale',
      ]);
      expect(await mcpConnectionRepository.countForUser('user-1')).toBe(3);
      expect((await mcpConnectionRepository.listForOrg('org-1')).map(c => c.slug)).toEqual(['orgdef']);
    });

    it('listForUser returns connections oldest first whatever order they were stored in', async () => {
      const at = (day: number) => new Date(Date.UTC(2026, 0, day));
      for (const [slug, day] of [
        ['newest', 3],
        ['oldest', 1],
        ['middle', 2],
      ] as const) {
        await McpConnection.collection.insertOne({
          ...baseConnection({ slug }),
          urlEnc: `enc:url-${slug}`,
          createdAt: at(day),
          updatedAt: at(day),
        });
      }

      expect((await mcpConnectionRepository.listForUser('user-1')).map(c => c.slug)).toEqual([
        'oldest',
        'middle',
        'newest',
      ]);
    });

    it('findByIdForOwner and deleteForOwner refuse another owner', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const stranger = { ownerType: 'user' as const, ownerKey: 'user-2' };

      expect(await mcpConnectionRepository.findByIdForOwner(created.id, stranger)).toBeNull();
      expect(await mcpConnectionRepository.deleteForOwner(created.id, stranger)).toBe(false);
      expect(await mcpConnectionRepository.findByIdForOwner('not-an-id', stranger)).toBeNull();

      expect(await mcpConnectionRepository.deleteForOwner(created.id, { ownerType: 'user', ownerKey: 'user-1' })).toBe(
        true
      );
      expect(await McpConnection.countDocuments({})).toBe(0);
    });

    it('updateDiscovery stores the tools, fingerprint, fetch time and server details', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const updated = await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('create_issue', { annotations: { readOnlyHint: false } })],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
        detectedTransport: 'streamable-http',
        serverInfo: { name: 'linear', version: '1.0.0' },
        dropped: 2,
      });
      expect(updated?.toolsFingerprint).toBe('fp-1');
      expect(updated?.toolsFetchedAt).toBeInstanceOf(Date);
      expect(updated).toMatchObject({ detectedTransport: 'streamable-http', toolsDropped: 2 });
      expect(updated?.serverInfo).toMatchObject({ name: 'linear', version: '1.0.0' });
      expect(updated?.tools[0]).toMatchObject({ name: 'create_issue', state: 'pending_review', enabled: false });
    });

    it('updateDiscovery drops a result that ran on a rotated API key and keeps one on the current key', async () => {
      const created = await mcpConnectionRepository.create(apiKeyConnection());
      await mcpConnectionRepository.setApiKey(created.id, OWNER, {
        headerName: 'Authorization',
        scheme: 'Bearer',
        valueEnc: 'enc:rotated',
        last4: 'wxyz',
      });
      const base = { tools: [tool('a')], fingerprint: 'fp-1', expectedFingerprint: null, expectedRevision: 0 };
      expect(
        await mcpConnectionRepository.updateDiscovery(created.id, {
          ...base,
          markConnected: true,
          expectedApiKeyValueEnc: 'enc:key',
        })
      ).toBeNull();
      const untouched = await McpConnection.findById(created.id);
      expect(untouched?.toolsFingerprint ?? null).toBeNull();
      expect(untouched?.tools ?? []).toHaveLength(0);

      const stored = await mcpConnectionRepository.updateDiscovery(created.id, {
        ...base,
        markConnected: true,
        expectedApiKeyValueEnc: 'enc:rotated',
      });
      expect(stored?.status).toBe('connected');
    });

    it('updateDiscovery with markConnected connects and clears lastError and authChallenge in one write', async () => {
      const created = await mcpConnectionRepository.create(
        apiKeyConnection({ status: 'error', lastError: { code: 'timeout', message: 'slow', at: new Date() } })
      );
      await mcpConnectionRepository.setPendingAuth(created.id, { scope: 'tools.read', message: 'sign in' });
      const updated = await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a')],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
        markConnected: true,
      });
      expect(updated?.status).toBe('connected');
      expect(updated?.lastError).toBeUndefined();
      expect(updated?.authChallenge).toBeUndefined();

      // An OAuth connection whose token was cleared does not match, like a lost compare-and-set.
      const oauth = await mcpConnectionRepository.create(baseConnection({ slug: 'oauthy', status: 'needs_reconnect' }));
      await mcpConnectionRepository.clearOAuthTokens(oauth.id, OWNER);
      expect(
        await mcpConnectionRepository.updateDiscovery(oauth.id, {
          tools: [tool('a')],
          fingerprint: 'fp-1',
          expectedFingerprint: null,
          expectedRevision: 0,
          markConnected: true,
        })
      ).toBeNull();
    });

    it('a discovery diffed against a stale fingerprint loses and leaves the review choices alone', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a')],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
      });
      await mcpConnectionRepository.setToolSettings(created.id, OWNER, [
        { name: 'a', enabled: true, state: 'active', approval: 'always_allow' },
      ]);

      // Two concurrent re-discoveries both read fp-1; the second must not overwrite the first.
      const [first, second] = await Promise.all([
        mcpConnectionRepository.updateDiscovery(created.id, {
          tools: [tool('a', { enabled: true, state: 'active', approval: 'always_allow' }), tool('b')],
          fingerprint: 'fp-2',
          expectedFingerprint: 'fp-1',
          expectedRevision: 2,
        }),
        mcpConnectionRepository.updateDiscovery(created.id, {
          tools: [tool('a')],
          fingerprint: 'fp-3',
          expectedFingerprint: 'fp-1',
          expectedRevision: 2,
        }),
      ]);
      expect([first, second].filter(r => r !== null)).toHaveLength(1);

      // A first discovery replayed after one already landed also loses.
      expect(
        await mcpConnectionRepository.updateDiscovery(created.id, {
          tools: [],
          fingerprint: 'fp-x',
          expectedFingerprint: null,
          expectedRevision: 0,
        })
      ).toBeNull();

      const stored = await mcpConnectionRepository.findById(created.id);
      expect(['fp-2', 'fp-3']).toContain(stored?.toolsFingerprint);
    });

    it('setToolSettings applies several tools in one write and ignores unknown names', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a'), tool('b'), tool('c')],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
      });

      const updated = await mcpConnectionRepository.setToolSettings(created.id, OWNER, [
        { name: 'a', enabled: true, state: 'active' },
        { name: 'b', approval: 'always_ask' },
        { name: 'a', approval: 'always_allow' },
        { name: 'missing', enabled: true },
      ]);
      expect(updated?.tools.map(t => [t.name, t.enabled, t.approval, t.state])).toEqual([
        ['a', true, 'always_allow', 'active'],
        ['b', false, 'always_ask', 'pending_review'],
        ['c', false, 'default', 'pending_review'],
      ]);

      await expect(
        mcpConnectionRepository.setToolSettings(created.id, OWNER, [
          { name: 'a', approval: 'whenever' as IMcpConnectionTool['approval'] },
        ])
      ).rejects.toThrow(/approval/);
      expect(
        await mcpConnectionRepository.setToolSettings(created.id, { ownerType: 'user', ownerKey: 'user-2' }, [
          { name: 'a', enabled: false },
        ])
      ).toBeNull();
    });

    it('updateSettings renames, toggles and reviews in one write, bound to the reviewed version', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a', { versionHash: 'v-a1' }), tool('b', { versionHash: 'v-b1' })],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
      });

      const updated = await mcpConnectionRepository.updateSettings(created.id, OWNER, {
        displayName: 'Linear (work)',
        enabled: false,
        tools: [{ name: 'a', versionHash: 'v-a1', enabled: true, state: 'active' }],
      });
      expect(updated).toMatchObject({ displayName: 'Linear (work)', enabled: false, toolsRevision: 2 });
      expect(updated?.tools.map(t => [t.name, t.enabled, t.state])).toEqual([
        ['a', true, 'active'],
        ['b', false, 'pending_review'],
      ]);

      // The server changed `b` after the reviewer loaded it: nothing in the write lands.
      await expect(
        mcpConnectionRepository.updateSettings(created.id, OWNER, {
          displayName: 'Should not land',
          tools: [
            { name: 'a', versionHash: 'v-a1', approval: 'always_allow' },
            { name: 'b', versionHash: 'v-b0', enabled: true, state: 'active' },
          ],
        })
      ).rejects.toThrow(McpToolVersionConflictError);
      const after = await mcpConnectionRepository.findById(created.id);
      expect(after).toMatchObject({ displayName: 'Linear (work)', toolsRevision: 2 });
      expect(after?.tools.map(t => [t.name, t.enabled, t.approval])).toEqual([
        ['a', true, 'default'],
        ['b', false, 'default'],
      ]);

      // Another owner reads as not found rather than as a conflict.
      expect(
        await mcpConnectionRepository.updateSettings(created.id, OTHER_USER_OWNER, {
          tools: [{ name: 'a', versionHash: 'stale', enabled: false }],
        })
      ).toBeNull();
    });

    it('updateSettings sets and clears the description without touching a tool, its review hash or the revision', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a', { versionHash: 'v-a1' }), tool('b', { versionHash: 'v-b1' })],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
      });
      await mcpConnectionRepository.updateSettings(created.id, OWNER, {
        tools: [{ name: 'a', versionHash: 'v-a1', enabled: true, state: 'active' }],
      });
      const before = await mcpConnectionRepository.findById(created.id);

      const described = await mcpConnectionRepository.updateSettings(created.id, OWNER, {
        description: 'Searches the team handbook.',
      });
      expect(described?.description).toBe('Searches the team handbook.');
      const cleared = await mcpConnectionRepository.updateSettings(created.id, OWNER, { description: '' });
      expect(cleared?.description).toBeUndefined();
      const raw = await McpConnection.collection.findOne({ _id: new mongoose.Types.ObjectId(created.id) });
      expect(raw).not.toHaveProperty('description');
      for (const after of [described, cleared, await mcpConnectionRepository.findById(created.id)]) {
        expect(after?.tools).toEqual(before?.tools);
        expect(after?.tools.map(t => t.versionHash)).toEqual(['v-a1', 'v-b1']);
        expect(after).toMatchObject({ toolsRevision: before?.toolsRevision, toolsFingerprint: 'fp-1' });
      }
      expect(
        await mcpConnectionRepository.updateSettings(created.id, OTHER_USER_OWNER, { description: 'Hijacked' })
      ).toBeNull();
      await expect(
        mcpConnectionRepository.create(baseConnection({ slug: 'long_note', description: 'x'.repeat(301) }))
      ).rejects.toThrow(/description/);
    });

    it('rename and setEnabled only reach the owner', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const stranger = { ownerType: 'user' as const, ownerKey: 'user-2' };

      expect(await mcpConnectionRepository.rename(created.id, stranger, 'Hijacked')).toBeNull();
      expect(await mcpConnectionRepository.setEnabled(created.id, stranger, false)).toBeNull();
      expect((await mcpConnectionRepository.rename(created.id, OWNER, 'Linear (work)'))?.displayName).toBe(
        'Linear (work)'
      );
      expect((await mcpConnectionRepository.setEnabled(created.id, OWNER, false))?.enabled).toBe(false);
    });

    it('stores the authorization-server endpoints and the step-up scope', async () => {
      const input = baseConnection();
      Object.assign(input.auth.oauth!, {
        tokenEndpoint: 'https://linear.app/oauth/token',
        revocationEndpoint: 'https://linear.app/oauth/revoke',
        registrationEndpoint: 'https://linear.app/oauth/register',
        tokenEndpointAuthMethod: 'none',
        issParameterSupported: true,
      });
      const created = await mcpConnectionRepository.create(input);
      expect((await mcpConnectionRepository.findById(created.id))?.auth.oauth).toMatchObject({
        tokenEndpoint: 'https://linear.app/oauth/token',
        revocationEndpoint: 'https://linear.app/oauth/revoke',
        registrationEndpoint: 'https://linear.app/oauth/register',
        tokenEndpointAuthMethod: 'none',
        issParameterSupported: true,
      });

      const stepUp = await mcpConnectionRepository.setStatus(created.id, 'needs_reconnect', {
        code: 'insufficient_scope',
        message: 'needs write',
        requiredScope: 'read write',
      });
      expect(stepUp?.lastError).toMatchObject({ code: 'insufficient_scope', requiredScope: 'read write' });
    });

    it('refuses to store blocked_by_policy', async () => {
      await expect(
        mcpConnectionRepository.create(
          baseConnection({ status: 'blocked_by_policy' as unknown as IMcpConnectionDocument['status'] })
        )
      ).rejects.toThrow(/status/);
    });

    it('setStatus requires a lastError for a failure status and refuses an unknown code', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const setStatus = mcpConnectionRepository.setStatus.bind(mcpConnectionRepository) as (
        id: string,
        status: string,
        lastError?: { code: string; message: string }
      ) => Promise<unknown>;

      await expect(setStatus(created.id, 'error')).rejects.toThrow(/requires a lastError/);
      await expect(setStatus(created.id, 'needs_reconnect')).rejects.toThrow(/requires a lastError/);
      await expect(setStatus(created.id, 'error', { code: 'kaboom', message: 'x' })).rejects.toThrow(/code/);
      expect((await mcpConnectionRepository.findById(created.id))?.status).toBe('connected');
    });

    it('setStatus records lastError and clears it on connected', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const failed = await mcpConnectionRepository.setStatus(created.id, 'needs_reconnect', {
        code: 'auth_failed',
        message: 'invalid_grant',
      });
      expect(failed?.lastError).toMatchObject({ code: 'auth_failed', message: 'invalid_grant' });

      const healed = await mcpConnectionRepository.setStatus(created.id, 'connected');
      expect(healed?.status).toBe('connected');
      expect(healed?.lastError).toBeUndefined();
    });

    it('setInitialOAuthTokens stores tokens without returning them and refuses a non-OAuth connection', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const stored = await mcpConnectionRepository.setInitialOAuthTokens(created.id, OWNER, {
        accessTokenEnc: 'enc:access-2',
        expiresAt: new Date(Date.now() + 3600_000),
      });
      expect(secretValues(stored)).toEqual([]);
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth?.accessTokenEnc).toBe('enc:access-2');
      expect(withCreds?.auth.oauth?.refreshTokenEnc).toBeUndefined();
      expect(toMcpConnectionPublic(stored!).auth.oauth).toMatchObject({ hasAccessToken: true, hasRefreshToken: false });

      const key = await mcpConnectionRepository.create(apiKeyConnection());
      expect(
        await mcpConnectionRepository.setInitialOAuthTokens(key.id, OWNER, { accessTokenEnc: 'enc:x' })
      ).toBeNull();
    });

    it('create reports an access-only OAuth connection as hasAccessToken without hasRefreshToken', async () => {
      const created = await mcpConnectionRepository.create(
        baseConnection({
          auth: {
            kind: 'oauth',
            oauth: { ...baseConnection().auth.oauth!, accessTokenEnc: 'enc:a', refreshTokenEnc: undefined },
          },
        })
      );
      const view = toMcpConnectionPublic((await mcpConnectionRepository.findById(created.id))!);
      expect(view.auth.oauth).toMatchObject({ hasAccessToken: true, hasRefreshToken: false });
    });

    it('setInitialOAuthTokens refuses another user and leaves the stored tokens unchanged', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      expect(
        await mcpConnectionRepository.setInitialOAuthTokens(created.id, OTHER_USER_OWNER, {
          accessTokenEnc: 'enc:hijack',
        })
      ).toBeNull();
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth).toMatchObject({ accessTokenEnc: 'enc:access', refreshTokenEnc: 'enc:refresh' });
    });
  });

  describe('org member connections', () => {
    const member = (userId: string, overrides: Partial<CreateInput> = {}) =>
      baseConnection({ ownerKey: userId, userId, organizationId: 'org-1', ...overrides });

    it('listMemberConnections returns members only, optionally by host, without schemas or secrets', async () => {
      const def = await mcpConnectionRepository.create(orgDefinition());
      await mcpConnectionRepository.create(member('user-1', { definitionId: def.id }));
      await mcpConnectionRepository.create(
        member('user-2', { slug: 'airtable', urlHost: 'mcp.airtable.com', displayUrl: 'https://mcp.airtable.com/mcp' })
      );
      await mcpConnectionRepository.create(baseConnection({ ownerKey: 'user-3', userId: 'user-3' }));

      const members = ['user-1', 'user-2', 'user-3'];
      const all = await mcpConnectionRepository.listMemberConnections('org-1', members);
      expect(all.map(c => c.userId).sort()).toEqual(['user-1', 'user-2']);
      const linear = await mcpConnectionRepository.listMemberConnections('org-1', members, {
        urlHost: 'MCP.LINEAR.APP',
      });
      expect(linear.map(c => c.userId)).toEqual(['user-1']);
      for (const doc of all) expect(secretValues(doc)).toEqual([]);
    });

    it('listMemberConnections leaves out a connection whose owner is no longer a member', async () => {
      await mcpConnectionRepository.create(member('user-1'));
      await mcpConnectionRepository.create(member('user-left', { slug: 'left' }));

      const listed = await mcpConnectionRepository.listMemberConnections('org-1', ['user-1']);
      expect(listed.map(c => c.userId)).toEqual(['user-1']);
      expect(await mcpConnectionRepository.listMemberConnections('org-1', [])).toEqual([]);
    });

    it('finds and cascades by definition, leaving the definition and other connections', async () => {
      const def = await mcpConnectionRepository.create(orgDefinition());
      await mcpConnectionRepository.create(member('user-1', { definitionId: def.id }));
      await mcpConnectionRepository.create(member('user-2', { definitionId: def.id }));
      await mcpConnectionRepository.create(member('user-3', { slug: 'other' }));

      expect((await mcpConnectionRepository.findByDefinitionId(def.id)).map(c => c.userId).sort()).toEqual([
        'user-1',
        'user-2',
      ]);
      expect(await mcpConnectionRepository.deleteByDefinitionId(def.id)).toBe(2);
      expect(await mcpConnectionRepository.findByDefinitionId(def.id)).toEqual([]);
      expect(await McpConnection.countDocuments({})).toBe(2);
    });

    it('deleteAllForUser removes only the user-owned connections', async () => {
      await mcpConnectionRepository.create(baseConnection({ slug: 'one' }));
      await mcpConnectionRepository.create(baseConnection({ slug: 'two' }));
      await mcpConnectionRepository.create(baseConnection({ ownerKey: 'user-2', userId: 'user-2' }));
      await mcpConnectionRepository.create(orgDefinition({ userId: 'user-1' }));

      expect(await mcpConnectionRepository.deleteAllForUser('user-1')).toBe(2);
      expect(await McpConnection.countDocuments({})).toBe(2);
      expect(await mcpConnectionRepository.listForOrg('org-1')).toHaveLength(1);
    });
  });

  describe('hot path and bounds', () => {
    it('listForUser keeps the input schemas and narrows by slug', async () => {
      const a = await mcpConnectionRepository.create(baseConnection({ slug: 'alpha' }));
      await mcpConnectionRepository.create(baseConnection({ slug: 'beta' }));
      await mcpConnectionRepository.updateDiscovery(a.id, {
        tools: [tool('t', { inputSchema: { type: 'object', properties: { q: { type: 'string' } } } })],
        fingerprint: 'fp',
        expectedFingerprint: null,
        expectedRevision: 0,
      });

      const all = await mcpConnectionRepository.listForUser('user-1');
      expect(all.map(c => c.slug).sort()).toEqual(['alpha', 'beta']);
      const narrowed = await mcpConnectionRepository.listForUser('user-1', { slugs: ['alpha'] });
      expect(narrowed.map(c => c.slug)).toEqual(['alpha']);
      expect(narrowed[0]?.tools[0]?.inputSchema).toMatchObject({ properties: { q: { type: 'string' } } });
      expect(await mcpConnectionRepository.listForUser('user-1', { slugs: [] })).toEqual([]);
    });

    it('the list and sweep reads drop tools.inputSchema and every secret', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('t')],
        fingerprint: 'fp',
        expectedFingerprint: null,
        expectedRevision: 0,
      });
      await mcpConnectionRepository.create(orgDefinition());

      const slim = [
        ...(await mcpConnectionRepository.listAllForUser('user-1')),
        ...(await mcpConnectionRepository.listForOrg('org-1')),
        ...(await mcpConnectionRepository.findByUrlHost('MCP.linear.app')),
      ];
      expect(slim).toHaveLength(4);
      for (const doc of slim) {
        expect(secretValues(doc)).toEqual([]);
        for (const t of doc.tools) expect(t).not.toHaveProperty('inputSchema');
      }
      expect(slim[0]?.tools[0]?.name).toBe('t');
    });

    it('refuses more than the tool cap and an oversized tool list', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const tooMany = Array.from({ length: MCP_CONNECTION_LIMITS.maxTools + 1 }, (_, i) => tool(`t${i}`));
      await expect(
        mcpConnectionRepository.updateDiscovery(created.id, {
          tools: tooMany,
          fingerprint: 'fp',
          expectedFingerprint: null,
          expectedRevision: 0,
        })
      ).rejects.toThrow(/tools/);

      const huge = Array.from({ length: 40 }, (_, i) =>
        tool(`t${i}`, { inputSchema: { blob: 'x'.repeat(16 * 1024) } })
      );
      await expect(
        mcpConnectionRepository.updateDiscovery(created.id, {
          tools: huge,
          fingerprint: 'fp',
          expectedFingerprint: null,
          expectedRevision: 0,
        })
      ).rejects.toThrow(/tools/);
      await expect(mcpConnectionRepository.create(baseConnection({ slug: 'big', tools: tooMany }))).rejects.toThrow(
        /tools/
      );
    });

    it('enforces the string and scope bounds', async () => {
      await expect(
        mcpConnectionRepository.create(
          baseConnection({ displayName: 'x'.repeat(MCP_CONNECTION_LIMITS.displayNameLength + 1) })
        )
      ).rejects.toThrow(/displayName/);
      await expect(
        mcpConnectionRepository.create(
          baseConnection({
            slug: 'longdesc',
            tools: [tool('t', { description: 'x'.repeat(MCP_CONNECTION_LIMITS.toolDescriptionLength + 1) })],
          })
        )
      ).rejects.toThrow(/description/);
      const tooManyScopes = baseConnection({ slug: 'scopes' });
      tooManyScopes.auth.oauth!.scopes = Array.from({ length: MCP_CONNECTION_LIMITS.maxScopes + 1 }, (_, i) => `s${i}`);
      await expect(mcpConnectionRepository.create(tooManyScopes)).rejects.toThrow(/scopes/);

      const created = await mcpConnectionRepository.create(baseConnection());
      await expect(
        mcpConnectionRepository.rename(created.id, OWNER, 'x'.repeat(MCP_CONNECTION_LIMITS.displayNameLength + 1))
      ).rejects.toThrow(/displayName/);
    });

    it('truncates untrusted server strings instead of failing the write', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const discovered = await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [],
        fingerprint: 'fp',
        expectedFingerprint: null,
        expectedRevision: 0,
        serverInfo: { name: 'n'.repeat(500), version: '1' },
      });
      expect(discovered?.serverInfo?.name).toHaveLength(MCP_CONNECTION_LIMITS.serverInfoFieldLength);

      const failed = await mcpConnectionRepository.setStatus(created.id, 'error', {
        code: 'protocol',
        message: 'm'.repeat(5000),
      });
      expect(failed?.lastError?.message).toHaveLength(MCP_CONNECTION_LIMITS.lastErrorMessageLength);
    });
  });

  describe('refresh lease', () => {
    it('exactly one of N concurrent acquirers wins', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, `holder-${i}`)
        )
      );
      const winners = results.flatMap(r => (r.outcome === 'acquired' ? [r.connection] : []));
      expect(winners).toHaveLength(1);
      expect(winners[0]?.auth.oauth?.refreshTokenEnc).toBe('enc:refresh');
      const losers = results.filter(r => r.outcome === 'held');
      expect(losers).toHaveLength(9);
      expect(losers[0]).toMatchObject({ holder: winners[0]?.refreshLease?.holder });
    });

    it('an expired lease can be taken over', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await McpConnection.updateOne(
        { _id: created.id },
        { $set: { refreshLease: { holder: 'crashed', until: new Date(Date.now() - 1000) } } }
      );

      const taken = await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'next');
      expect(taken.outcome === 'acquired' && taken.connection.refreshLease?.holder).toBe('next');
    });

    it('tells a deleted connection apart from a held lease', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'a');
      expect(await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'b')).toMatchObject({
        outcome: 'held',
        holder: 'a',
      });
      await mcpConnectionRepository.deleteForOwner(created.id, OWNER);
      expect(await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'b')).toEqual({
        outcome: 'not_found',
      });
      expect(await mcpConnectionRepository.acquireRefreshLease('not-an-id', OWNER, 'b')).toEqual({
        outcome: 'not_found',
      });
    });

    it('completeRefresh stores the tokens and frees the lease for the holder only', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'a');

      const done = await mcpConnectionRepository.completeRefresh(created.id, 'a', {
        accessTokenEnc: 'enc:access-2',
        refreshTokenEnc: 'enc:refresh-2',
      });
      expect(done).not.toBeNull();
      expect(secretValues(done)).toEqual([]);
      expect(done?.refreshLease).toBeUndefined();
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth).toMatchObject({ accessTokenEnc: 'enc:access-2', refreshTokenEnc: 'enc:refresh-2' });
    });

    it('setNeedsReconnectIfHolder writes only while the caller holds the lease', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'slow');
      await McpConnection.updateOne({ _id: created.id }, { $set: { 'refreshLease.until': new Date(Date.now() - 1) } });
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'successor');
      const lastError = { code: 'invalid_grant', message: 'sign in again' };

      expect(await mcpConnectionRepository.setNeedsReconnectIfHolder(created.id, 'slow', lastError)).toBeNull();
      expect((await mcpConnectionRepository.findByIdForOwner(created.id, OWNER))?.status).not.toBe('needs_reconnect');

      const done = await mcpConnectionRepository.setNeedsReconnectIfHolder(created.id, 'successor', lastError);
      expect(done).toMatchObject({ status: 'needs_reconnect', lastError: { code: 'invalid_grant' } });
    });

    it('gives the lease clear headroom over an OAuth request timeout', () => {
      expect(MCP_REFRESH_LEASE_TTL_MS).toBeGreaterThanOrEqual(2 * 10_000);
    });

    it('a stale holder cannot write after a successor took the expired lease', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'slow');
      await McpConnection.updateOne({ _id: created.id }, { $set: { 'refreshLease.until': new Date(Date.now() - 1) } });
      expect((await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'successor')).outcome).toBe(
        'acquired'
      );
      await mcpConnectionRepository.completeRefresh(created.id, 'successor', {
        accessTokenEnc: 'enc:access-new',
        refreshTokenEnc: 'enc:refresh-new',
      });

      expect(
        await mcpConnectionRepository.completeRefresh(created.id, 'slow', {
          accessTokenEnc: 'enc:access-stale',
          refreshTokenEnc: 'enc:refresh-stale',
        })
      ).toBeNull();
      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth).toMatchObject({
        accessTokenEnc: 'enc:access-new',
        refreshTokenEnc: 'enc:refresh-new',
      });
    });

    it('a reconnect clears what the new grant did not return and voids an in-flight refresh', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await McpConnection.updateOne(
        { _id: created.id },
        { $set: { 'auth.oauth.expiresAt': new Date(Date.now() - 1000), 'auth.oauth.grantedScope': 'read' } }
      );
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'old-grant');

      await mcpConnectionRepository.setInitialOAuthTokens(created.id, OWNER, { accessTokenEnc: 'enc:access-new' });

      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth?.accessTokenEnc).toBe('enc:access-new');
      expect(withCreds?.auth.oauth?.refreshTokenEnc).toBeUndefined();
      expect(withCreds?.auth.oauth?.expiresAt).toBeUndefined();
      expect(withCreds?.auth.oauth?.grantedScope).toBeUndefined();
      expect(withCreds?.refreshLease).toBeUndefined();
      expect(
        await mcpConnectionRepository.completeRefresh(created.id, 'old-grant', { accessTokenEnc: 'enc:access-stale' })
      ).toBeNull();
    });

    it('a refresh that returns no expiry clears the stored one and keeps an unrotated refresh token', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await McpConnection.updateOne(
        { _id: created.id },
        { $set: { 'auth.oauth.expiresAt': new Date(Date.now() - 1000) } }
      );
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'a');

      await mcpConnectionRepository.completeRefresh(created.id, 'a', { accessTokenEnc: 'enc:access-2' });

      const withCreds = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCreds?.auth.oauth?.expiresAt).toBeUndefined();
      expect(withCreds?.auth.oauth?.refreshTokenEnc).toBe('enc:refresh');
    });

    it('only the holder can release, and release frees the lease', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'a');

      expect((await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'b')).outcome).toBe('held');
      expect(await mcpConnectionRepository.releaseRefreshLease(created.id, 'b')).toBe(false);
      expect(await mcpConnectionRepository.releaseRefreshLease(created.id, 'a')).toBe(true);
      expect((await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'b')).outcome).toBe('acquired');
    });

    it('refuses a lease to another user or an org owner and leaves the connection unleased', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());

      expect(await mcpConnectionRepository.acquireRefreshLease(created.id, OTHER_USER_OWNER, 'intruder')).toEqual({
        outcome: 'not_found',
      });
      expect(await mcpConnectionRepository.acquireRefreshLease(created.id, ORG_OWNER, 'intruder')).toEqual({
        outcome: 'not_found',
      });

      expect((await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER))?.refreshLease).toBeUndefined();
      expect((await mcpConnectionRepository.acquireRefreshLease(created.id, OWNER, 'real')).outcome).toBe('acquired');
    });
  });

  describe('tools revision', () => {
    const discover = (id: string, expectedFingerprint: string | null, expectedRevision: number, tools = [tool('a')]) =>
      mcpConnectionRepository.updateDiscovery(id, {
        tools,
        fingerprint: `fp-${tools.length}`,
        expectedFingerprint,
        expectedRevision,
      });

    it('starts at 0 and is bumped by every discovery and every review write', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      expect((await mcpConnectionRepository.findById(created.id))?.toolsRevision).toBe(0);

      expect((await discover(created.id, null, 0))?.toolsRevision).toBe(1);
      const reviewed = await mcpConnectionRepository.setToolSettings(created.id, OWNER, [{ name: 'a', enabled: true }]);
      expect(reviewed?.toolsRevision).toBe(2);
    });

    it('a review saved between the discovery read and its write survives: the write loses and must re-merge', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await discover(created.id, null, 0);

      // Discovery reads the connection (fp-1, revision 1) and starts merging...
      const read = await mcpConnectionRepository.findById(created.id);
      // ...the user approves the tool meanwhile...
      await mcpConnectionRepository.setToolSettings(created.id, OWNER, [
        { name: 'a', enabled: true, state: 'active', approval: 'always_allow' },
      ]);
      // ...and the discovery write, merged against the stale read, must not land.
      const stale = await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a'), tool('b')],
        fingerprint: 'fp-2',
        expectedFingerprint: read!.toolsFingerprint ?? null,
        expectedRevision: read!.toolsRevision ?? 0,
      });
      expect(stale).toBeNull();
      const afterLoss = await mcpConnectionRepository.findById(created.id);
      expect(afterLoss?.tools[0]).toMatchObject({
        name: 'a',
        enabled: true,
        state: 'active',
        approval: 'always_allow',
      });

      // The retry re-reads and re-merges against the current revision, and lands.
      const retried = await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a', { enabled: true, state: 'active', approval: 'always_allow' }), tool('b')],
        fingerprint: 'fp-2',
        expectedFingerprint: afterLoss!.toolsFingerprint ?? null,
        expectedRevision: afterLoss!.toolsRevision ?? 0,
      });
      expect(retried?.tools.map(t => [t.name, t.enabled])).toEqual([
        ['a', true],
        ['b', false],
      ]);
    });

    it('treats a document written before the field existed as revision 0', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      await McpConnection.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(created.id) },
        { $unset: { toolsRevision: 1 } }
      );
      expect((await discover(created.id, null, 0))?.toolsRevision).toBe(1);
    });

    it('the generic writers refuse the tools fields', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      for (const patch of [{ tools: [] }, { toolsFingerprint: 'x' }, { toolsRevision: 9 }]) {
        await expect(mcpConnectionRepository.update({ id: created.id, ...patch })).rejects.toThrow(
          McpConnectionProtectedFieldError
        );
      }
    });
  });

  describe('tool input schemas', () => {
    const jsonSchema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { 'issue.id': { $ref: '#/$defs/id' }, 'tilde~key': { type: 'string' }, '~d': { type: 'number' } },
      $defs: { id: { type: 'string', pattern: '^[a-z]+$' } },
      required: ['issue.id'],
    };

    it('round-trips $-prefixed and dotted keys through discovery, every read and the hot path', async () => {
      const created = await mcpConnectionRepository.create(baseConnection());
      const updated = await mcpConnectionRepository.updateDiscovery(created.id, {
        tools: [tool('a', { inputSchema: jsonSchema })],
        fingerprint: 'fp-1',
        expectedFingerprint: null,
        expectedRevision: 0,
      });
      expect(updated?.tools[0]?.inputSchema).toEqual(jsonSchema);
      expect((await mcpConnectionRepository.findById(created.id))?.tools[0]?.inputSchema).toEqual(jsonSchema);
      expect((await mcpConnectionRepository.listForUser('user-1'))[0]?.tools[0]?.inputSchema).toEqual(jsonSchema);
      expect((await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER))?.tools[0]?.inputSchema).toEqual(
        jsonSchema
      );
    });

    it('measures the stored size with the schema keys escaped', () => {
      const plain = [tool('a', { inputSchema: { type: 'object' } })];
      const escaped = [tool('a', { inputSchema: { $defs: {}, 'a.b': 1 } })];
      expect(measureStoredMcpToolsBytes(plain)).toBe(Buffer.byteLength(JSON.stringify(plain)));
      // `$defs` -> `~ddefs` and `a.b` -> `a~pb`: one extra byte each.
      expect(measureStoredMcpToolsBytes(escaped)).toBe(Buffer.byteLength(JSON.stringify(escaped)) + 2);

      let deep: Record<string, unknown> = {};
      for (let i = 0; i < 10_000; i++) deep = { a: deep };
      expect(() => measureStoredMcpToolsBytes([tool('a', { inputSchema: deep })])).toThrow(RangeError);
    });

    it('round-trips through create too', async () => {
      const created = await mcpConnectionRepository.create(
        baseConnection({ tools: [tool('a', { inputSchema: jsonSchema })] })
      );
      expect(created.tools[0]?.inputSchema).toEqual(jsonSchema);
      expect((await mcpConnectionRepository.findById(created.id))?.tools[0]?.inputSchema).toEqual(jsonSchema);
    });
  });

  describe('API key rotation and pending auth', () => {
    it('setApiKey replaces the key for the owner of an api_key connection only', async () => {
      const created = await mcpConnectionRepository.create(apiKeyConnection());
      const rotation = { headerName: 'X-Api-Key', scheme: 'raw' as const, valueEnc: 'enc:new-key', last4: 'wxyz' };

      expect(await mcpConnectionRepository.setApiKey(created.id, OTHER_USER_OWNER, rotation)).toBeNull();
      const rotated = await mcpConnectionRepository.setApiKey(created.id, OWNER, rotation);
      expect(rotated?.auth.apiKey).toEqual({ headerName: 'X-Api-Key', scheme: 'raw', last4: 'wxyz' });
      const withCredentials = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
      expect(withCredentials?.auth.apiKey?.valueEnc).toBe('enc:new-key');

      const oauth = await mcpConnectionRepository.create(baseConnection({ slug: 'oauthy' }));
      expect(await mcpConnectionRepository.setApiKey(oauth.id, OWNER, rotation)).toBeNull();
    });

    describe('setOAuthConfig', () => {
      const config = {
        resource: 'https://mcp.example.com/mcp',
        issuer: 'https://auth.example.com',
        authorizationServerUrl: 'https://auth.example.com',
        tokenEndpoint: 'https://auth.example.com/token',
        revocationEndpoint: 'https://auth.example.com/revoke',
        scopes: ['read'],
        clientMode: 'dcr' as const,
        clientRegistrationId: 'reg-1',
      };

      it('flips a none connection to oauth for its owner only', async () => {
        const created = await mcpConnectionRepository.create(baseConnection({ auth: { kind: 'none' }, slug: 'plain' }));
        expect(await mcpConnectionRepository.setOAuthConfig(created.id, OTHER_USER_OWNER, config)).toBeNull();
        const updated = await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config);
        expect(updated?.auth).toMatchObject({ kind: 'oauth', oauth: { ...config } });
        expect(updated?.status).toBe('pending_auth');
      });

      it('changes scopes and registration only for the OAuth connection owner', async () => {
        const created = await mcpConnectionRepository.create(baseConnection({ slug: 'reconfigured' }));
        await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config);
        const changed = { ...config, scopes: ['write'], clientRegistrationId: 'reg-2' };

        expect(await mcpConnectionRepository.setOAuthConfig(created.id, OTHER_USER_OWNER, changed)).toBeNull();
        expect((await mcpConnectionRepository.findByIdForOwner(created.id, OWNER))?.auth.oauth).toMatchObject({
          scopes: ['read'],
          clientRegistrationId: 'reg-1',
        });

        const updated = await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, changed);
        expect(updated?.auth.oauth).toMatchObject({ scopes: ['write'], clientRegistrationId: 'reg-2' });
        expect((await mcpConnectionRepository.findByIdForOwner(created.id, OWNER))?.auth.oauth).toMatchObject({
          scopes: ['write'],
          clientRegistrationId: 'reg-2',
        });
      });

      it('refuses a non-user owner even when the owner key matches', async () => {
        const created = await mcpConnectionRepository.create(baseConnection({ slug: 'non_user_owner' }));
        await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config);
        const changed = { ...config, scopes: ['write'], clientRegistrationId: 'reg-2' };

        expect(
          await mcpConnectionRepository.setOAuthConfig(
            created.id,
            { ownerType: 'org', ownerKey: OWNER.ownerKey },
            changed
          )
        ).toBeNull();
        expect((await mcpConnectionRepository.findByIdForOwner(created.id, OWNER))?.auth.oauth).toMatchObject({
          scopes: ['read'],
          clientRegistrationId: 'reg-1',
        });
      });

      it('does not leave a connected none connection offered once it has no token', async () => {
        const created = await mcpConnectionRepository.create(
          baseConnection({ auth: { kind: 'none' }, slug: 'was_open' })
        );
        await McpConnection.updateOne({ _id: created.id }, { $set: { status: 'connected' } });
        const updated = await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config);
        expect(updated?.status).toBe('pending_auth');
      });

      it('keeps a connected OAuth connection with a token connected', async () => {
        const created = await mcpConnectionRepository.create(baseConnection({ slug: 'keeps' }));
        await mcpConnectionRepository.setInitialOAuthTokens(created.id, OWNER, { accessTokenEnc: 'enc:access' });
        await McpConnection.updateOne({ _id: created.id }, { $set: { status: 'connected' } });
        const updated = await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config);
        expect(updated?.status).toBe('connected');
      });

      it('refuses an api_key connection', async () => {
        const created = await mcpConnectionRepository.create(apiKeyConnection());
        expect(await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config)).toBeNull();
      });

      it('leaves tokens alone and clears optional fields it is not given', async () => {
        const created = await mcpConnectionRepository.create(baseConnection({ slug: 'signed_in' }));
        await mcpConnectionRepository.setInitialOAuthTokens(created.id, OWNER, {
          accessTokenEnc: 'enc:access',
          refreshTokenEnc: 'enc:refresh',
        });
        await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, config);
        const { revocationEndpoint: _dropped, clientRegistrationId: _also, ...rest } = config;
        await mcpConnectionRepository.setOAuthConfig(created.id, OWNER, { ...rest, clientMode: 'cimd' });

        const stored = await mcpConnectionRepository.findByIdWithCredentials(created.id, OWNER);
        expect(stored?.auth.oauth).toMatchObject({
          clientMode: 'cimd',
          accessTokenEnc: 'enc:access',
          refreshTokenEnc: 'enc:refresh',
          hasAccessToken: true,
        });
        expect(stored?.auth.oauth?.revocationEndpoint).toBeUndefined();
        expect(stored?.auth.oauth?.clientRegistrationId).toBeUndefined();
      });
    });

    it('setPendingAuth records the challenge and the reason, and drops an over-long URL', async () => {
      const created = await mcpConnectionRepository.create(baseConnection({ auth: { kind: 'none' }, status: 'error' }));
      const updated = await mcpConnectionRepository.setPendingAuth(created.id, {
        resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource/mcp',
        scope: 'tools.read',
        message: 'The server requires sign-in',
      });
      expect(updated).toMatchObject({
        status: 'pending_auth',
        authChallenge: {
          resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource/mcp',
          scope: 'tools.read',
        },
        lastError: { code: 'auth_required', message: 'The server requires sign-in', requiredScope: 'tools.read' },
      });

      const long = await mcpConnectionRepository.setPendingAuth(created.id, {
        resourceMetadataUrl: `https://auth.example.com/${'x'.repeat(MCP_CONNECTION_LIMITS.authChallengeUrlLength)}`,
        message: 'again',
      });
      expect(long?.authChallenge?.resourceMetadataUrl).toBeUndefined();
      expect(toMcpConnectionPublic(long!)).not.toHaveProperty('authChallenge');
    });
  });

  describe('connection cap', () => {
    const connectionNumber = (n: number) =>
      apiKeyConnection({ slug: `conn_${n}`, urlEnc: `enc:url-${n}`, urlHost: `mcp${n}.example.com` });

    it('refuses the create that would pass the cap', async () => {
      for (let n = 0; n < 3; n++) await mcpConnectionRepository.createWithinUserCap(connectionNumber(n), 3);
      await expect(mcpConnectionRepository.createWithinUserCap(connectionNumber(3), 3)).rejects.toThrow(
        McpConnectionCapError
      );
      expect(await mcpConnectionRepository.countForUser('user-1')).toBe(3);
    });

    it('lets an uncontended create under the cap through', async () => {
      for (let n = 0; n < 2; n++) await mcpConnectionRepository.createWithinUserCap(connectionNumber(n), 3);
      await expect(mcpConnectionRepository.createWithinUserCap(connectionNumber(2), 3)).resolves.toMatchObject({
        slug: 'conn_2',
      });
      expect(await mcpConnectionRepository.countForUser('user-1')).toBe(3);
    });

    it('never exceeds the cap under concurrent creates', async () => {
      for (let n = 0; n < 2; n++) await mcpConnectionRepository.createWithinUserCap(connectionNumber(n), 3);
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => mcpConnectionRepository.createWithinUserCap(connectionNumber(10 + i), 3))
      );
      const created = results.filter(r => r.status === 'fulfilled').length;
      const rejected = results.filter(r => r.status === 'rejected');
      expect(created).toBeLessThanOrEqual(1);
      for (const failure of rejected)
        expect((failure as PromiseRejectedResult).reason).toBeInstanceOf(McpConnectionCapError);
      expect(await mcpConnectionRepository.countForUser('user-1')).toBeLessThanOrEqual(3);
    });

    it('counts per user, and refuses an org definition', async () => {
      await mcpConnectionRepository.createWithinUserCap(connectionNumber(0), 1);
      await expect(
        mcpConnectionRepository.createWithinUserCap(apiKeyConnection({ ownerKey: 'user-2', userId: 'user-2' }), 1)
      ).resolves.toMatchObject({ userId: 'user-2' });
      await expect(mcpConnectionRepository.createWithinUserCap(orgDefinition(), 5)).rejects.toThrow(/user connections/);
    });
  });

  describe('malformed ids', () => {
    const BAD_ID = 'not-an-id';
    it.each([
      ['setStatus', () => mcpConnectionRepository.setStatus(BAD_ID, 'connected'), null],
      ['markUsed', () => mcpConnectionRepository.markUsed(BAD_ID), undefined],
      ['releaseRefreshLease', () => mcpConnectionRepository.releaseRefreshLease(BAD_ID, 'h'), false],
      [
        'completeRefresh',
        () => mcpConnectionRepository.completeRefresh(BAD_ID, 'h', { accessTokenEnc: 'enc:a' }),
        null,
      ],
      [
        'setInitialOAuthTokens',
        () => mcpConnectionRepository.setInitialOAuthTokens(BAD_ID, OWNER, { accessTokenEnc: 'enc:a' }),
        null,
      ],
      ['clearOAuthTokens', () => mcpConnectionRepository.clearOAuthTokens(BAD_ID, OWNER), null],
      [
        'updateDiscovery',
        () =>
          mcpConnectionRepository.updateDiscovery(BAD_ID, {
            tools: [],
            fingerprint: 'f',
            expectedFingerprint: null,
            expectedRevision: 0,
          }),
        null,
      ],
      ['deleteForOwner', () => mcpConnectionRepository.deleteForOwner(BAD_ID, OWNER), false],
      [
        'setApiKey',
        () =>
          mcpConnectionRepository.setApiKey(BAD_ID, OWNER, {
            headerName: 'X',
            scheme: 'raw',
            valueEnc: 'e',
            last4: '1',
          }),
        null,
      ],
      ['setPendingAuth', () => mcpConnectionRepository.setPendingAuth(BAD_ID, { message: 'm' }), null],
      [
        'setOAuthConfig',
        () =>
          mcpConnectionRepository.setOAuthConfig(BAD_ID, OWNER, {
            resource: 'r',
            issuer: 'i',
            authorizationServerUrl: 'a',
            scopes: [],
            clientMode: 'dcr',
          }),
        null,
      ],
    ])('%s returns its empty value for a malformed id without throwing', async (_name, call, expected) => {
      expect(await call()).toBe(expected);
    });
  });

  describe('platform connectors', () => {
    const ADMIN_OWNER = { ownerType: 'user' as const, ownerKey: 'admin-1' };
    const platformConnection = (overrides: Partial<CreateInput> = {}): CreateInput =>
      apiKeyConnection({
        ...PLATFORM_MCP_OWNER,
        userId: 'admin-1',
        slug: 'docs',
        displayName: 'Docs',
        displayUrl: 'https://mcp.example.com/mcp',
        urlHost: 'mcp.example.com',
        ...overrides,
      });

    it.each([
      ['another owner key', platformConnection({ ownerKey: 'admin-1' })],
      ['an organization', platformConnection({ organizationId: 'org-1' })],
      ['OAuth sign-in', baseConnection({ ...PLATFORM_MCP_OWNER, userId: 'admin-1' })],
    ])('refuses a platform connection with %s', async (_label, input) => {
      await expect(mcpConnectionRepository.create(input)).rejects.toThrow(/platform connection/);
    });

    it('is offered to a user who switched it on, after their own connections', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      await mcpConnectionRepository.create(apiKeyConnection({ slug: 'mine' }));
      const on = { platformIds: [shared.id] };

      expect((await mcpConnectionRepository.listForUser('user-1', on)).map(c => c.slug)).toEqual(['mine', 'docs']);
      expect((await mcpConnectionRepository.listForUser('user-2', on)).map(c => c.id)).toEqual([shared.id]);
      expect(
        (await mcpConnectionRepository.listForUser('user-2', { ...on, slugs: ['mine'] })).map(c => c.slug)
      ).toEqual([]);
      expect(
        (await mcpConnectionRepository.listForUser('user-2', { ...on, slugs: ['docs'] })).map(c => c.slug)
      ).toEqual(['docs']);
    });

    it('is offered to no user who has not switched it on, and not after it is recreated', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      await mcpConnectionRepository.create(apiKeyConnection({ slug: 'mine' }));

      expect((await mcpConnectionRepository.listForUser('user-1')).map(c => c.slug)).toEqual(['mine']);
      expect(await mcpConnectionRepository.listForUser('user-2')).toEqual([]);
      expect(await mcpConnectionRepository.listForUser('user-2', { platformIds: [] })).toEqual([]);
      expect(await mcpConnectionRepository.listForUser('user-2', { platformIds: ['not-an-id'] })).toEqual([]);

      await mcpConnectionRepository.deleteForOwner(shared.id, PLATFORM_MCP_OWNER);
      const recreated = await mcpConnectionRepository.create(platformConnection());
      expect(await mcpConnectionRepository.listForUser('user-2', { platformIds: [shared.id] })).toEqual([]);
      expect((await mcpConnectionRepository.listForUser('user-2', { platformIds: [recreated.id] })).length).toBe(1);
    });

    it('is not offered while switched off or not connected, and is again once switched back on', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      const on = { platformIds: [shared.id] };
      await mcpConnectionRepository.setEnabled(shared.id, PLATFORM_MCP_OWNER, false);
      expect(await mcpConnectionRepository.listForUser('user-2', on)).toEqual([]);

      await mcpConnectionRepository.setEnabled(shared.id, PLATFORM_MCP_OWNER, true);
      expect((await mcpConnectionRepository.listForUser('user-2', on)).map(c => c.id)).toEqual([shared.id]);

      await mcpConnectionRepository.setStatus(shared.id, 'needs_reconnect', { code: 'auth_failed', message: 'm' });
      expect(await mcpConnectionRepository.listForUser('user-2', on)).toEqual([]);
    });

    it('gives way to a user connection with the same slug, even one that is switched off', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      const own = await mcpConnectionRepository.create(apiKeyConnection({ slug: 'docs' }));
      const on = { platformIds: [shared.id] };

      expect((await mcpConnectionRepository.listForUser('user-1', on)).map(c => c.id)).toEqual([own.id]);
      await mcpConnectionRepository.setEnabled(own.id, OWNER, false);
      expect(await mcpConnectionRepository.listForUser('user-1', on)).toEqual([]);
      expect((await mcpConnectionRepository.listForUser('user-2', on)).map(c => c.ownerType)).toEqual(['platform']);
    });

    it('records a use at most once a minute, while a user connection records every use', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      const own = await mcpConnectionRepository.create(apiKeyConnection({ slug: 'mine' }));
      const lastUsed = async (id: string) => (await McpConnection.findById(id))?.lastUsedAt?.getTime();
      const setLastUsed = (id: string, at: Date) => McpConnection.updateOne({ _id: id }, { $set: { lastUsedAt: at } });

      await mcpConnectionRepository.markUsed(shared.id);
      expect(await lastUsed(shared.id)).toEqual(expect.any(Number));

      const recent = new Date(Date.now() - 10_000);
      await setLastUsed(shared.id, recent);
      await setLastUsed(own.id, recent);
      await mcpConnectionRepository.markUsed(shared.id);
      await mcpConnectionRepository.markUsed(own.id);
      expect(await lastUsed(shared.id)).toBe(recent.getTime());
      expect(await lastUsed(own.id)).toBeGreaterThan(recent.getTime());

      const old = new Date(Date.now() - 61_000);
      await setLastUsed(shared.id, old);
      await mcpConnectionRepository.markUsed(shared.id);
      expect(await lastUsed(shared.id)).toBeGreaterThan(old.getTime());
    });

    it('keeps platform slugs unique among themselves and lists them', async () => {
      await mcpConnectionRepository.create(platformConnection());
      await mcpConnectionRepository.create(platformConnection({ slug: 'wiki' }));
      await expect(mcpConnectionRepository.create(platformConnection())).rejects.toBeInstanceOf(
        McpConnectionSlugConflictError
      );

      expect((await mcpConnectionRepository.listPlatformSlugs()).sort()).toEqual(['docs', 'wiki']);
      const listed = await mcpConnectionRepository.listPlatform();
      expect(listed.map(c => c.slug)).toEqual(['docs', 'wiki']);
      for (const path of MCP_CONNECTION_SECRET_PATHS) expect(listed[0]).not.toHaveProperty(path);
    });

    it('lists the platform connectors to one host and no user connection to it', async () => {
      const onHost = await mcpConnectionRepository.create(platformConnection());
      await mcpConnectionRepository.create(platformConnection({ slug: 'wiki', urlHost: 'wiki.example.com' }));
      await mcpConnectionRepository.create(apiKeyConnection({ slug: 'mine', urlHost: 'mcp.example.com' }));

      expect((await mcpConnectionRepository.listPlatformByHost('MCP.example.com')).map(c => c.id)).toEqual([onHost.id]);
    });

    it('is in none of the per-user reads or deletes, not even those of the admin who created it', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());

      expect(await mcpConnectionRepository.listAllForUser('admin-1')).toEqual([]);
      expect(await mcpConnectionRepository.countForUser('admin-1')).toBe(0);
      expect(await mcpConnectionRepository.listMemberConnections('org-1', ['admin-1'])).toEqual([]);
      expect(await mcpConnectionRepository.deleteAllForUser('admin-1')).toBe(0);
      expect(await mcpConnectionRepository.findByIdForOwner(shared.id, PLATFORM_MCP_OWNER)).not.toBeNull();
    });

    it('cannot be read or written through a user owner, including its creator', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      const key = { headerName: 'Authorization', scheme: 'Bearer' as const, valueEnc: 'enc:other', last4: 'zzzz' };

      for (const owner of [OWNER, ADMIN_OWNER]) {
        expect(await mcpConnectionRepository.findByIdForOwner(shared.id, owner)).toBeNull();
        expect(await mcpConnectionRepository.findByIdWithCredentials(shared.id, owner)).toBeNull();
        expect(await mcpConnectionRepository.setApiKey(shared.id, owner, key)).toBeNull();
        expect(await mcpConnectionRepository.updateSettings(shared.id, owner, { enabled: false })).toBeNull();
        expect(await mcpConnectionRepository.rename(shared.id, owner, 'Renamed')).toBeNull();
        expect(await mcpConnectionRepository.deleteForOwner(shared.id, owner)).toBe(false);
      }

      const stored = await mcpConnectionRepository.findByIdWithCredentials(shared.id, PLATFORM_MCP_OWNER);
      expect(stored).toMatchObject({ displayName: 'Docs', enabled: true });
      expect(stored?.auth.apiKey).toMatchObject({ valueEnc: 'enc:key', last4: 'abcd' });
    });

    it('rotates its key under the platform owner and never becomes an OAuth connection', async () => {
      const shared = await mcpConnectionRepository.create(platformConnection());
      const key = { headerName: 'X-Api-Key', scheme: 'raw' as const, valueEnc: 'enc:rotated', last4: 'wxyz' };

      expect((await mcpConnectionRepository.setApiKey(shared.id, PLATFORM_MCP_OWNER, key))?.auth.apiKey?.last4).toBe(
        'wxyz'
      );
      expect(
        await mcpConnectionRepository.setOAuthConfig(shared.id, PLATFORM_MCP_OWNER, {
          resource: 'r',
          issuer: 'i',
          authorizationServerUrl: 'a',
          scopes: [],
          clientMode: 'dcr',
        })
      ).toBeNull();
      expect(await mcpConnectionRepository.acquireRefreshLease(shared.id, PLATFORM_MCP_OWNER, 'h')).toEqual({
        outcome: 'not_found',
      });
      const stored = await mcpConnectionRepository.findByIdWithCredentials(shared.id, PLATFORM_MCP_OWNER);
      expect(stored?.auth).toMatchObject({ kind: 'api_key', apiKey: { valueEnc: 'enc:rotated' } });
    });
  });
});
