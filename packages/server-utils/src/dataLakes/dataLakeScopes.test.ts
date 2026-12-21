// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ApiKeyScope, FILE_READ_TOOL_NAMES, type IDataLakeDocument } from '@bike4mind/common';
import { SCOPE_STAGING_ENV_VAR } from '../middlewares/apiKeyScopeGate';
import {
  DATA_LAKE_READ_SCOPES,
  DATA_LAKE_READ_OR_SHARE_SCOPES,
  DATA_LAKE_SHARE_SCOPES,
  DATA_LAKE_WRITE_SCOPES,
  DATA_LAKE_QUERY_SCOPES,
  assertDataLakeShareScope,
  assertDataLakeWriteScope,
  assertDataLakeTagWriteScope,
  apiKeyToolsDeniedFor,
  dataLakeToolsDeniedFor,
  credentialExecutionFields,
} from './dataLakeScopes';

const key = (...scopes: ApiKeyScope[]) => ({ apiKeyInfo: { scopes } });

// Cleared both before and after: the ambient environment (e.g. a real deploy-shaped
// API_KEY_SCOPE_STAGING loaded via .env) must not leak into the first test either.
beforeEach(() => {
  delete process.env[SCOPE_STAGING_ENV_VAR];
});

afterEach(() => {
  delete process.env[SCOPE_STAGING_ENV_VAR];
});

describe('data-lake API-key scopes', () => {
  it('never lists admin:* in a gate', () => {
    // A route is in its staging grace period only while EVERY scope it accepts is
    // staged, and admin:* is unstageable - one mention here would leave this whole
    // family with no grace period and 403 every key in circulation on deploy.
    const all = [
      ...DATA_LAKE_READ_SCOPES,
      ...DATA_LAKE_WRITE_SCOPES,
      ...DATA_LAKE_SHARE_SCOPES,
      ...DATA_LAKE_READ_OR_SHARE_SCOPES,
      ...DATA_LAKE_QUERY_SCOPES,
    ];
    expect(all).not.toContain(ApiKeyScope.ADMIN);
  });

  it('lets a write key read, but does not let a read key write', () => {
    expect(DATA_LAKE_READ_SCOPES).toContain(ApiKeyScope.DATALAKE_WRITE);
    expect(() => assertDataLakeWriteScope(key(ApiKeyScope.DATALAKE_WRITE))).not.toThrow();
    expect(() => assertDataLakeWriteScope(key(ApiKeyScope.DATALAKE_READ))).toThrow(/datalake:write/);
  });

  it('lets a query key reach the read-gated routes it calls back into, but not the reverse', () => {
    expect(DATA_LAKE_READ_SCOPES).toContain(ApiKeyScope.DATALAKE_QUERY);
    expect(DATA_LAKE_QUERY_SCOPES).not.toContain(ApiKeyScope.DATALAKE_READ);
    expect(DATA_LAKE_QUERY_SCOPES).not.toContain(ApiKeyScope.DATALAKE_WRITE);
  });

  it('gates a lake-membership tag write only when the tag list actually reaches into a lake', async () => {
    await expect(assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_READ), ['datalake:some-lake'])).rejects.toThrow(
      /datalake:write/
    );
    await expect(
      assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_WRITE), ['datalake:some-lake'])
    ).resolves.not.toThrow();
    await expect(assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_READ), ['plain-tag'])).resolves.not.toThrow();
  });

  describe('the prefix-arm signal for a new file', () => {
    const lake = (overrides: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
      ({
        id: 'lake1',
        name: 'Lake',
        slug: 'lake',
        datalakeTag: 'datalake:lake',
        fileTagPrefix: 'proj:',
        createdByUserId: 'user1',
        status: 'active',
        ...overrides,
      }) as IDataLakeDocument;

    const dbWith = (lakes: IDataLakeDocument[]) => ({ dataLakes: { find: async () => lakes } });

    it("requires datalake:write when a plain tag matches the caller's own lake prefix", async () => {
      const newFile = { userId: 'user1', db: dbWith([lake()]) };
      await expect(
        assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_READ), ['proj:invoice'], newFile)
      ).rejects.toThrow(/datalake:write/);
      await expect(
        assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_WRITE), ['proj:invoice'], newFile)
      ).resolves.not.toThrow();
    });

    it('leaves a tag alone when it matches no lake the caller owns', async () => {
      const newFile = { userId: 'user1', db: dbWith([lake({ createdByUserId: 'someone-else' })]) };
      await expect(
        assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_READ), ['proj:invoice'], newFile)
      ).resolves.not.toThrow();
    });

    it('skips the candidate-lake query entirely when no tag could carry a prefix arm', async () => {
      const find = async () => {
        throw new Error('should not query candidate lakes for a colon-free tag set');
      };
      const newFile = { userId: 'user1', db: { dataLakes: { find } } };
      await expect(
        assertDataLakeTagWriteScope(key(ApiKeyScope.DATALAKE_READ), ['plain-tag'], newFile)
      ).resolves.not.toThrow();
    });
  });

  it('does not let a write key re-share a lake', () => {
    expect(() => assertDataLakeShareScope(key(ApiKeyScope.DATALAKE_SHARE))).not.toThrow();
    expect(() => assertDataLakeShareScope(key(ApiKeyScope.DATALAKE_WRITE))).toThrow(/datalake:share/);
  });

  it('leaves JWT/browser callers alone', () => {
    expect(() => assertDataLakeWriteScope({})).not.toThrow();
    expect(() => assertDataLakeShareScope({})).not.toThrow();
  });

  it('denies a key caller whose scopes came back undefined or empty, rather than failing open', () => {
    expect(() => assertDataLakeWriteScope({ apiKeyInfo: {} })).toThrow(/datalake:write/);
    expect(() => assertDataLakeWriteScope({ apiKeyInfo: { scopes: [] } })).toThrow(/datalake:write/);
  });

  it('honors staging, so the grace period covers the per-method asserts too', () => {
    process.env[SCOPE_STAGING_ENV_VAR] = ApiKeyScope.DATALAKE_WRITE;
    expect(() => assertDataLakeWriteScope(key(ApiKeyScope.AI_CHAT))).not.toThrow();
    expect(() => assertDataLakeShareScope(key(ApiKeyScope.AI_CHAT))).toThrow();
  });

  it('staging datalake:share re-opens the share doors that already enforce', () => {
    // The lever is per-scope, not per-route, so staging this scope to grandfather a
    // late-arriving door also drops the guard on every door already enforcing it:
    // data-lakes/[id]/grants, .../visibility, and .../transfer-ownership (which comes
    // through this assert). Pinned because that cost is invisible at the call site -
    // and this assert, unlike apiKeyAuth's door gate, logs nothing on a staged pass,
    // so the keys sliding through never reach the re-mint cross-check either.
    process.env[SCOPE_STAGING_ENV_VAR] = ApiKeyScope.DATALAKE_SHARE;
    expect(() => assertDataLakeShareScope(key(ApiKeyScope.AI_CHAT))).not.toThrow();
  });
});

describe('dataLakeToolsDeniedFor', () => {
  it('denies only the write tools to a key holding datalake:read but not datalake:write', () => {
    expect(dataLakeToolsDeniedFor(key(ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_READ))).toEqual([
      'create_data_lake',
      'save_content_to_data_lake',
    ]);
  });

  it('also denies the list tool to a chat key without any data-lake read scope', () => {
    expect(dataLakeToolsDeniedFor(key(ApiKeyScope.AI_CHAT))).toEqual([
      'list_my_data_lakes',
      'create_data_lake',
      'save_content_to_data_lake',
    ]);
  });

  it('denies all three to a key whose scopes came back undefined (fails closed)', () => {
    expect(dataLakeToolsDeniedFor({ apiKeyInfo: {} })).toHaveLength(3);
  });

  it('denies nothing to a key holding datalake:write', () => {
    expect(dataLakeToolsDeniedFor(key(ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE))).toEqual([]);
  });

  it('denies nothing to a JWT/browser caller', () => {
    expect(dataLakeToolsDeniedFor({})).toEqual([]);
  });

  it('denies the write tools to an MCP key even when it holds datalake:write', () => {
    const scopes = [ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE];
    expect(dataLakeToolsDeniedFor({ apiKeyInfo: { scopes, exposureCeiling: 'private' } })).toEqual([
      'create_data_lake',
      'save_content_to_data_lake',
    ]);
    expect(apiKeyToolsDeniedFor({ apiKeyInfo: { scopes, exposureCeiling: 'org' } })).toEqual(
      expect.arrayContaining(['create_data_lake', 'save_content_to_data_lake'])
    );
  });
});

describe('credentialExecutionFields', () => {
  it('carries the denials and key id for a key lacking datalake:write', () => {
    expect(
      credentialExecutionFields({
        keyId: 'key-1',
        scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_READ, ApiKeyScope.READ_FILES],
      })
    ).toEqual({
      scopeDeniedTools: ['create_data_lake', 'save_content_to_data_lake'],
      adminRoleWithheld: true,
      authOrigin: 'apiKey',
      apiKeyId: 'key-1',
    });
  });

  it('omits the denials but keeps the key id for a key holding datalake:write', () => {
    expect(
      credentialExecutionFields({ keyId: 'key-1', scopes: [ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES] })
    ).toEqual({
      adminRoleWithheld: true,
      authOrigin: 'apiKey',
      apiKeyId: 'key-1',
    });
  });

  it('denies the knowledge-base tools to a key without files:read', () => {
    expect(
      credentialExecutionFields({ keyId: 'key-1', scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE] })
    ).toMatchObject({ scopeDeniedTools: [...FILE_READ_TOOL_NAMES] });
    expect(
      credentialExecutionFields({
        keyId: 'key-1',
        scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES],
      })
    ).not.toHaveProperty('scopeDeniedTools');
  });

  it('does not withhold the admin role from a key holding admin:*', () => {
    expect(
      credentialExecutionFields({
        keyId: 'key-1',
        scopes: [ApiKeyScope.ADMIN, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES],
      })
    ).toEqual({ authOrigin: 'apiKey', apiKeyId: 'key-1' });
  });

  it('stamps the connected app for an exchange key and not for a personal key', () => {
    const scopes = [ApiKeyScope.DATALAKE_WRITE];
    expect(credentialExecutionFields({ keyId: 'key-1', scopes, oauthExchangeClientId: 'app-a' })).toMatchObject({
      oauthClientId: 'app-a',
    });
    expect(credentialExecutionFields({ keyId: 'key-1', scopes })).not.toHaveProperty('oauthClientId');
  });

  it('refuses a credential with no key id rather than recording a session run', () => {
    expect(() => credentialExecutionFields({ keyId: '', scopes: [ApiKeyScope.DATALAKE_WRITE] })).toThrow(/key id/);
  });

  it('persists the lake-write denial for an MCP key holding datalake:write', () => {
    expect(
      credentialExecutionFields({
        keyId: 'key-1',
        scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES],
        exposureCeiling: 'private',
      })
    ).toMatchObject({ scopeDeniedTools: ['create_data_lake', 'save_content_to_data_lake'] });
  });

  it('marks a JWT/browser caller as a session', () => {
    expect(credentialExecutionFields(undefined)).toEqual({ authOrigin: 'session' });
  });
});
