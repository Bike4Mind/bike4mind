// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Keep @bike4mind/common real so we assert against the actual settingsMap default; mock only
// the model + middleware seams. AdminSettings.find(...).lean() returns whatever we stage below.
let stored: Array<Record<string, unknown>> = [];
let lastFilter: { settingName: { $in: string[] } } | undefined;
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  AdminSettings: {
    find: (filter: typeof lastFilter) => {
      lastFilter = filter;
      return { lean: () => Promise.resolve(stored) };
    },
  },
}));
// `enc:` marks ciphertext so a test can prove the mask is derived from decrypted plaintext.
// A non-`enc:` value passes through, matching decryptAtRest's plaintext-coexistence contract.
vi.mock('@bike4mind/utils/security', () => ({
  decryptAtRest: (v: unknown) => (typeof v === 'string' && v.startsWith('enc:') ? v.slice(4) : v),
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({ get: (handler: (...a: unknown[]) => unknown) => handler }),
}));
vi.mock('@bike4mind/server-utils/utils/publicSettingsArtifact', () => ({
  ensurePublicSettingsArtifactOncePerInstance: vi.fn(() => Promise.resolve()),
}));

import handler from '../fetch';
import {
  ApiKeyScope,
  SENSITIVE_SETTING_MASK,
  allSettingDefinitions,
  settingsMap,
  userReadableSettingKeys,
} from '@bike4mind/common';

const runHandler = async (user: object = { isAdmin: true }, apiKeyInfo?: { scopes: string[] }) => {
  const json = vi.fn((x: unknown) => x);
  const req = { user, apiKeyInfo, logger: { info: vi.fn(), error: vi.fn() } };
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, { json });
  return json.mock.calls[0][0] as Array<{ settingName: string; settingValue: unknown }>;
};

describe('settings/fetch catalog by caller', () => {
  const fullCatalog = allSettingDefinitions().map(s => s.key);

  it.each([
    ['a full admin', { isAdmin: true }, fullCatalog],
    ['a settings:manage delegate', { isAdmin: false, adminPermissions: ['settings:manage'] }, fullCatalog],
    ['a delegate without settings:manage', { isAdmin: false, adminPermissions: ['support:read'] }, null],
    ['a non-admin', { isAdmin: false }, null],
  ])('queries the right keys for %s', async (_label, user, expected) => {
    stored = [];
    await runHandler(user);
    expect(lastFilter?.settingName.$in).toEqual(expected ?? userReadableSettingKeys());
  });
});

describe('settings/fetch API key catalog scope', () => {
  it.each([
    ['full admin', { isAdmin: true }, true],
    ['settings delegate', { isAdmin: false, adminPermissions: ['settings:manage'] }, true],
    ['other delegate', { isAdmin: false, adminPermissions: ['support:read'] }, false],
    ['non-admin', { isAdmin: false }, false],
  ])('requires ADMIN scope as well as settings:manage for a %s', async (_label, user, hasSettingsPermission) => {
    stored = [];
    for (const scopes of [[], [ApiKeyScope.AI_CHAT], [ApiKeyScope.ADMIN]]) {
      await runHandler(user, { scopes });
      const expected =
        hasSettingsPermission && scopes.includes(ApiKeyScope.ADMIN)
          ? allSettingDefinitions().map(setting => setting.key)
          : userReadableSettingKeys();
      expect(lastFilter?.settingName.$in).toEqual(expected);
    }
  });
});

describe('settings/fetch temporary-change marker', () => {
  const temporaryChange = {
    value: true,
    previousValue: false,
    hadRow: true,
    endsAt: '2027-01-04T09:30:00.000Z',
    setBy: { userId: 'u1', name: 'Alex' },
  };

  it.each([
    ['a full admin', { isAdmin: true }, undefined, true],
    ['a settings:manage delegate', { isAdmin: false, adminPermissions: ['settings:manage'] }, undefined, true],
    ['a delegate without settings:manage', { isAdmin: false, adminPermissions: ['support:read'] }, undefined, false],
    ['a non-admin', { isAdmin: false }, undefined, false],
    ['an admin API key without the ADMIN scope', { isAdmin: true }, { scopes: [ApiKeyScope.ME_READ] }, false],
  ])('for %s', async (_label, user, apiKeyInfo, expected) => {
    stored = [{ settingName: 'EnableMementos', settingValue: true, temporaryChange }];
    const row = (await runHandler(user, apiKeyInfo)).find(s => s.settingName === 'EnableMementos');
    expect(row?.settingValue).toBe(true);
    if (expected) expect(row).toMatchObject({ temporaryChange });
    else expect(row).not.toHaveProperty('temporaryChange');
  });
});

describe('settings/fetch defaultEmbeddingModel server-resolved default', () => {
  beforeEach(() => {
    stored = [];
    vi.clearAllMocks();
  });

  it('surfaces the server-resolved default when no admin override is stored', async () => {
    const result = await runHandler();
    const entry = result.filter(s => s.settingName === 'defaultEmbeddingModel');
    expect(entry).toHaveLength(1);
    expect(entry[0].settingValue).toBe(settingsMap.defaultEmbeddingModel.defaultValue);
  });

  it('does not override a stored admin value (no duplicate entry)', async () => {
    stored = [{ settingName: 'defaultEmbeddingModel', settingValue: 'text-embedding-3-large' }];
    const result = await runHandler();
    const entry = result.filter(s => s.settingName === 'defaultEmbeddingModel');
    expect(entry).toHaveLength(1);
    expect(entry[0].settingValue).toBe('text-embedding-3-large');
  });
});

describe('settings/fetch sensitive value redaction', () => {
  beforeEach(() => {
    stored = [];
    vi.clearAllMocks();
  });

  const sensitiveKeys = (Object.values(settingsMap) as Array<{ key: string; isSensitive?: boolean }>)
    .filter(s => s.isSensitive === true)
    .map(s => s.key);

  it('never returns a stored value for any isSensitive setting', async () => {
    expect(sensitiveKeys.length).toBeGreaterThan(0);
    stored = sensitiveKeys.map(key => ({ settingName: key, settingValue: `sk-live-${key}-tail` }));

    const result = await runHandler();
    const serialized = JSON.stringify(result);

    for (const key of sensitiveKeys) {
      const entry = result.find(s => s.settingName === key);
      expect(entry?.settingValue).toBe(`${SENSITIVE_SETTING_MASK}tail`);
      expect(serialized).not.toContain(`sk-live-${key}-tail`);
    }
  });

  it('masks the decrypted plaintext, so the mask carries the real last-4 not the ciphertext tail', async () => {
    // Stored as ciphertext ending in a hash tail; decrypted plaintext ends in "real".
    stored = [{ settingName: 'anthropicDemoKey', settingValue: 'enc:sk-ant-api03-real' }];
    const result = await runHandler();
    const entry = result.find(s => s.settingName === 'anthropicDemoKey');
    expect(entry?.settingValue).toBe(`${SENSITIVE_SETTING_MASK}real`);
    expect(JSON.stringify(result)).not.toContain('sk-ant-api03-real');
  });

  it('still returns non-sensitive values in full', async () => {
    stored = [{ settingName: 'enforceMFA', settingValue: 'true' }];
    const result = await runHandler();
    expect(result.find(s => s.settingName === 'enforceMFA')?.settingValue).toBe('true');
  });

  it('returns a non-sensitive value exactly as stored, never decrypting it', async () => {
    stored = [{ settingName: 'enforceMFA', settingValue: 'enc:sk-ant-api03-real' }];
    const result = await runHandler();
    expect(result.find(s => s.settingName === 'enforceMFA')?.settingValue).toBe('enc:sk-ant-api03-real');
  });

  it('reports an unconfigured sensitive setting as empty, not as a mask', async () => {
    stored = [{ settingName: 'anthropicDemoKey', settingValue: '' }];
    const result = await runHandler();
    expect(result.find(s => s.settingName === 'anthropicDemoKey')?.settingValue).toBe('');
  });
});

describe('settings/fetch enforceCredits hosted lock', () => {
  beforeEach(() => {
    stored = [];
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reports true on a hosted deployment even when false is stored', async () => {
    vi.stubEnv('B4M_SELF_HOST', undefined);
    stored = [{ settingName: 'enforceCredits', settingValue: false }];
    const result = await runHandler();
    const entry = result.filter(s => s.settingName === 'enforceCredits');
    expect(entry).toHaveLength(1);
    expect(entry[0].settingValue).toBe(true);
  });

  it('does not add an entry on a hosted deployment when none is stored', async () => {
    vi.stubEnv('B4M_SELF_HOST', undefined);
    const result = await runHandler();
    expect(result.some(s => s.settingName === 'enforceCredits')).toBe(false);
  });

  it('passes a stored false through unchanged on a self-host deployment', async () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    stored = [{ settingName: 'enforceCredits', settingValue: false }];
    const result = await runHandler();
    expect(result.find(s => s.settingName === 'enforceCredits')?.settingValue).toBe(false);
  });
});
