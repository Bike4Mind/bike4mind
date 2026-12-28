import { describe, expect, it } from 'vitest';
import { settingsMap, userReadableSettingKeys } from '../schemas/settings';
import {
  INTEGRATION_IDS,
  INTEGRATIONS,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS,
  MCP_PRESET_IDS,
  OAUTH_PRESET_IDS,
  PLANNED_INTEGRATION_IDS,
  getMcpPresetAuth,
  getMcpPresetHost,
  getMcpPresetUrl,
  isMcpPresetId,
  isPlannedIntegrationId,
  requestableIntegrationIds,
  withPresetAvailability,
} from './catalog';
import { INTEGRATION_CATEGORIES, INTEGRATION_LOGO_KEYS } from './types';

const settingKeys = new Set(Object.keys(settingsMap));

describe('integrations catalog invariants', () => {
  it('has unique entry, capability and model provider ids', () => {
    expect(new Set(INTEGRATION_IDS).size).toBe(INTEGRATION_IDS.length);
    expect(new Set(MODEL_PROVIDER_IDS).size).toBe(MODEL_PROVIDER_IDS.length);
    const capabilityIds = INTEGRATIONS.flatMap(i => i.capabilities.map(c => c.id));
    expect(new Set(capabilityIds).size).toBe(capabilityIds.length);
  });

  it('names a real setting for every entry and capability flag', () => {
    const flags = INTEGRATIONS.flatMap(i => [i.flag, ...i.capabilities.map(c => c.flag)]).filter(Boolean);
    expect(flags.length).toBeGreaterThan(0);
    for (const flag of flags) expect(settingKeys.has(flag as string)).toBe(true);
  });

  it('makes every gating flag, and every parent it dependsOn, readable by a non-admin client', () => {
    // A flag the client cannot read resolves to its compiled default for non-admins, which
    // would show them a status that disagrees with the server.
    const readable = new Set(userReadableSettingKeys());
    const parentOf = (key: string) => (settingsMap as Record<string, { dependsOn?: string }>)[key]?.dependsOn;
    for (const i of INTEGRATIONS) {
      for (const flag of [i.flag, ...i.capabilities.map(c => c.flag)]) {
        for (let key: string | undefined = flag; key; key = parentOf(key)) expect(readable).toContain(key);
      }
    }
  });

  it('gives no planned entry a ga capability', () => {
    for (const i of INTEGRATIONS.filter(entry => entry.stage === 'planned')) {
      expect(i.capabilities.filter(c => c.stage === 'ga')).toEqual([]);
    }
  });

  it('gives every live entry at least one capability, none of them planned', () => {
    for (const i of INTEGRATIONS.filter(entry => entry.stage !== 'planned')) {
      expect(i.capabilities.length).toBeGreaterThan(0);
      expect(i.capabilities.filter(c => c.stage === 'planned')).toEqual([]);
    }
  });

  it('gives a ga entry at least one ga capability and a beta entry none', () => {
    for (const i of INTEGRATIONS) {
      if (i.stage === 'ga') expect(i.capabilities.some(c => c.stage === 'ga')).toBe(true);
      if (i.stage === 'beta') expect(i.capabilities.some(c => c.stage === 'ga')).toBe(false);
    }
  });

  it('uses only known categories and logo keys', () => {
    const logos = new Set<string>(INTEGRATION_LOGO_KEYS);
    for (const i of INTEGRATIONS) {
      expect(INTEGRATION_CATEGORIES).toContain(i.category);
      expect(logos.has(i.logo)).toBe(true);
    }
    for (const m of MODEL_PROVIDERS) expect(logos.has(m.logo)).toBe(true);
  });

  it('lists the ids planned on every deployment', () => {
    expect(PLANNED_INTEGRATION_IDS.length).toBe(13);
    for (const id of PLANNED_INTEGRATION_IDS) expect(isPlannedIntegrationId(id)).toBe(true);
    expect(isPlannedIntegrationId('github')).toBe(false);
    expect(isPlannedIntegrationId('not-an-integration')).toBe(false);
    expect(isPlannedIntegrationId('__proto__')).toBe(false);
    for (const id of MCP_PRESET_IDS) expect(isPlannedIntegrationId(id)).toBe(false);
  });
});

describe('custom MCP connector presets', () => {
  it('makes every preset a beta entry behind the custom connectors switch, with its sign-in method', () => {
    expect(Object.fromEntries(MCP_PRESET_IDS.map(id => [id, getMcpPresetAuth(id)]))).toEqual({
      airtable: 'api_key',
      gitlab: 'api_key',
      linear: 'api_key',
      hubspot: 'oauth',
      asana: 'oauth',
    });
    expect([...OAUTH_PRESET_IDS].sort()).toEqual(['asana', 'hubspot']);
    for (const id of MCP_PRESET_IDS) {
      const entry = INTEGRATIONS.find(i => i.id === id)!;
      expect(entry.stage).toBe('beta');
      expect(entry.flag).toBe('EnableCustomMcpConnectors');
      expect(entry.capabilities.length).toBeGreaterThan(0);
    }
  });

  it('pre-fills an https server URL per preset and resolves its host from the catalog', () => {
    expect(getMcpPresetUrl('linear')).toBe('https://mcp.linear.app/mcp');
    expect(getMcpPresetUrl('airtable')).toBe('https://mcp.airtable.com/mcp');
    expect(getMcpPresetUrl('gitlab')).toBe('https://gitlab.com/api/v4/mcp');
    expect(getMcpPresetUrl('hubspot')).toBe('https://mcp.hubspot.com');
    expect(getMcpPresetUrl('asana')).toBe('https://mcp.asana.com/v2/mcp');
    expect(getMcpPresetHost('linear')).toBe('mcp.linear.app');
    expect(getMcpPresetHost('airtable')).toBe('mcp.airtable.com');
    expect(getMcpPresetHost('gitlab')).toBe('gitlab.com');
    expect(getMcpPresetHost('hubspot')).toBe('mcp.hubspot.com');
    expect(getMcpPresetHost('asana')).toBe('mcp.asana.com');
    for (const id of MCP_PRESET_IDS) expect(new URL(getMcpPresetUrl(id)!).protocol).toBe('https:');
  });

  it('knows no preset for any other id, including prototype keys', () => {
    for (const id of ['github', 'salesforce', 'not-an-integration', '__proto__', 'constructor', '']) {
      expect(isMcpPresetId(id)).toBe(false);
      expect(getMcpPresetHost(id)).toBeUndefined();
      expect(getMcpPresetUrl(id)).toBeUndefined();
      expect(getMcpPresetAuth(id)).toBeUndefined();
    }
    expect(isMcpPresetId(undefined)).toBe(false);
    expect(getMcpPresetHost(undefined)).toBeUndefined();
  });
});

describe('OAuth preset availability', () => {
  const entry = (id: string) => INTEGRATIONS.find(i => i.id === id)!;

  it('turns an OAuth preset that is not offered back into a plain planned entry', () => {
    const { name, description, category, logo } = entry('hubspot');
    expect(withPresetAvailability(entry('hubspot'), ['asana'])).toEqual({
      id: 'hubspot',
      name,
      description,
      category,
      logo,
      stage: 'planned',
      capabilities: [],
    });
  });

  it('leaves an offered OAuth preset, and every other entry, as the catalog has it', () => {
    expect(withPresetAvailability(entry('hubspot'), ['hubspot'])).toBe(entry('hubspot'));
    for (const id of ['linear', 'github', 'salesforce']) expect(withPresetAvailability(entry(id), [])).toBe(entry(id));
  });

  it('makes an OAuth preset requestable only while it is not configured', () => {
    expect([...requestableIntegrationIds([])].sort()).toEqual([...PLANNED_INTEGRATION_IDS, 'asana', 'hubspot'].sort());
    expect(requestableIntegrationIds(['hubspot'])).toContain('asana');
    expect(requestableIntegrationIds(['hubspot'])).not.toContain('hubspot');
    expect(requestableIntegrationIds(OAUTH_PRESET_IDS)).toEqual(PLANNED_INTEGRATION_IDS);
  });
});
