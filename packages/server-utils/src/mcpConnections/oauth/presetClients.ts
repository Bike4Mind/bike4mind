import { Logger } from '@bike4mind/observability';
import { OAUTH_PRESET_IDS, parseCustomMcpPresetClients, type McpPresetId } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';

// Kept apart from clientIdentity.ts so a route that only asks which presets are configured does not
// load the MCP SDK.

export interface ManualOAuthClient {
  clientId: string;
  clientSecret?: string;
}

/** A malformed setting is logged, never silent, and never quoted. */
async function loadPresetClients(): Promise<Record<string, ManualOAuthClient>> {
  const raw = getSettingsValue(
    'customMcpPresetClients',
    await getSettingsMap({ adminSettings: adminSettingsRepository }),
    ''
  );
  const parsed = parseCustomMcpPresetClients(raw);
  // The parser message can quote the value around the error, which holds client secrets: never log it.
  if (!parsed.ok) Logger.warn('[mcpOAuth] customMcpPresetClients is unusable (invalid JSON or shape)');
  return parsed.clients;
}

/** The admin-registered client for a catalog preset, if any. */
export async function presetClientFor(presetId: string | undefined): Promise<ManualOAuthClient | undefined> {
  if (!presetId) return undefined;
  const clients = await loadPresetClients();
  return Object.hasOwn(clients, presetId) ? clients[presetId] : undefined;
}

/** The OAuth presets users can sign in to on this deployment. Ids only, so it is safe to send to a client. */
export async function configuredOAuthPresetIds(): Promise<McpPresetId[]> {
  const clients = await loadPresetClients();
  return OAUTH_PRESET_IDS.filter(id => Object.hasOwn(clients, id));
}
