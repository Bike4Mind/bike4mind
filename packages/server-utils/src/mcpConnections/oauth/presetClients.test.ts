import { Logger } from '@bike4mind/observability';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ settings: '' as string }));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: async () => ({}),
  getSettingsValue: () => h.settings,
}));

import { configuredOAuthPresetIds, presetClientFor } from './presetClients';

const client = { clientId: 'fake-client-id', clientSecret: 'fake-client-secret' };

beforeEach(() => {
  h.settings = '';
  vi.spyOn(Logger, 'warn')
    .mockClear()
    .mockImplementation(() => undefined);
});

describe('configuredOAuthPresetIds', () => {
  it('names the OAuth presets with a saved client, by id only', async () => {
    h.settings = JSON.stringify({ hubspot: client });
    expect(await configuredOAuthPresetIds()).toEqual(['hubspot']);
    h.settings = JSON.stringify({ asana: client, hubspot: client });
    expect([...(await configuredOAuthPresetIds())].sort()).toEqual(['asana', 'hubspot']);
  });

  it('ignores API-key presets, unknown ids and prototype keys', async () => {
    h.settings = `{"linear":${JSON.stringify(client)},"nope":${JSON.stringify(client)},"constructor":${JSON.stringify(client)}}`;
    expect(await configuredOAuthPresetIds()).toEqual([]);
  });

  it('is empty for a blank setting, without a warning', async () => {
    expect(await configuredOAuthPresetIds()).toEqual([]);
    expect(Logger.warn).not.toHaveBeenCalled();
  });

  it('is empty for a malformed setting, and the warning never quotes it', async () => {
    // Unquoted, because the parser message quotes the text around an unexpected token.
    h.settings = '{"hubspot":{"clientId":"fake-client-id","clientSecret":FAKE-client-secret}}';
    expect(await configuredOAuthPresetIds()).toEqual([]);
    expect(Logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(Logger.warn).mock.calls)).not.toMatch(/FAKE|Secret|fake-client/);
  });
});

describe('presetClientFor', () => {
  it('finds a saved client by its own key only', async () => {
    h.settings = JSON.stringify({ hubspot: client });
    expect(await presetClientFor('hubspot')).toEqual(client);
    for (const id of [undefined, 'asana', 'constructor', '__proto__']) {
      expect(await presetClientFor(id)).toBeUndefined();
    }
  });
});
