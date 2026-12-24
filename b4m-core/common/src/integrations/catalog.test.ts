import { describe, expect, it } from 'vitest';
import { settingsMap, userReadableSettingKeys } from '../schemas/settings';
import {
  COMPOSIO_INTEGRATIONS,
  INTEGRATION_IDS,
  INTEGRATIONS,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS,
  MCP_PRESET_IDS,
  PLANNED_INTEGRATION_IDS,
  getComposioIntegration,
  getMcpPresetHost,
  getMcpPresetUrl,
  isMcpPresetId,
  isPlannedIntegrationId,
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

  it('lists the planned ids, and only those are requestable', () => {
    expect(PLANNED_INTEGRATION_IDS.length).toBe(15);
    for (const id of PLANNED_INTEGRATION_IDS) expect(isPlannedIntegrationId(id)).toBe(true);
    expect(isPlannedIntegrationId('github')).toBe(false);
    expect(isPlannedIntegrationId('not-an-integration')).toBe(false);
    expect(isPlannedIntegrationId('__proto__')).toBe(false);
    for (const id of ['linear', 'airtable', 'gitlab']) expect(isPlannedIntegrationId(id)).toBe(false);
  });
});

describe('custom MCP connector presets', () => {
  it('makes Linear, Airtable and GitLab beta API-key presets behind the custom connectors switch', () => {
    expect([...MCP_PRESET_IDS].sort()).toEqual(['airtable', 'gitlab', 'linear']);
    for (const id of MCP_PRESET_IDS) {
      const entry = INTEGRATIONS.find(i => i.id === id)!;
      expect(entry.stage).toBe('beta');
      expect(entry.flag).toBe('EnableCustomMcpConnectors');
      expect(entry.remoteMcp?.auth).toBe('api_key');
      expect(entry.capabilities.length).toBeGreaterThan(0);
    }
  });

  it('pre-fills an https server URL per preset and resolves its host from the catalog', () => {
    expect(getMcpPresetUrl('linear')).toBe('https://mcp.linear.app/mcp');
    expect(getMcpPresetUrl('airtable')).toBe('https://mcp.airtable.com/mcp');
    expect(getMcpPresetUrl('gitlab')).toBe('https://gitlab.com/api/v4/mcp');
    expect(getMcpPresetHost('linear')).toBe('mcp.linear.app');
    expect(getMcpPresetHost('airtable')).toBe('mcp.airtable.com');
    expect(getMcpPresetHost('gitlab')).toBe('gitlab.com');
    for (const id of MCP_PRESET_IDS) expect(new URL(getMcpPresetUrl(id)!).protocol).toBe('https:');
  });

  it('knows no preset for any other id, including prototype keys', () => {
    for (const id of ['github', 'hubspot', 'not-an-integration', '__proto__', 'constructor', '']) {
      expect(isMcpPresetId(id)).toBe(false);
      expect(getMcpPresetHost(id)).toBeUndefined();
      expect(getMcpPresetUrl(id)).toBeUndefined();
    }
    expect(isMcpPresetId(undefined)).toBe(false);
    expect(getMcpPresetHost(undefined)).toBeUndefined();
  });
});

describe('Composio-backed entries', () => {
  it('backs Gmail, HubSpot and Asana without changing their stage', () => {
    expect(COMPOSIO_INTEGRATIONS.map(i => i.id).sort()).toEqual(['asana', 'gmail', 'hubspot']);
    for (const entry of COMPOSIO_INTEGRATIONS) {
      expect(entry.stage).toBe('planned');
      expect(entry.composio.tools.length).toBeGreaterThan(0);
      const prefix = `${entry.composio.toolkit.toUpperCase()}_`;
      for (const tool of entry.composio.tools) expect(tool.startsWith(prefix)).toBe(true);
    }
  });

  it('resolves only catalog ids that carry a toolkit', () => {
    expect(getComposioIntegration('gmail')?.composio.toolkit).toBe('gmail');
    expect(getComposioIntegration('github')).toBeUndefined();
    expect(getComposioIntegration('__proto__')).toBeUndefined();
    expect(getComposioIntegration(42)).toBeUndefined();
  });
});
