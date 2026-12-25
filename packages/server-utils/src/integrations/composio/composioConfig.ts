import { COMPOSIO_INTEGRATIONS, type ComposioIntegration } from '@bike4mind/common';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { isFeatureEnabled } from '../../middlewares/featureFlag';

export interface ComposioConfig {
  apiKey: string;
  webhookSecret?: string;
  /** Catalog apps the admin turned on; empty until one is selected. */
  enabledIntegrations: ComposioIntegration[];
}

/** The catalog entries named by the stored `composioEnabledApps`; unknown ids and malformed values enable nothing. */
export function resolveEnabledComposioIntegrations(stored: unknown): ComposioIntegration[] {
  if (!Array.isArray(stored)) return [];
  const ids = new Set(stored.filter((id): id is string => typeof id === 'string').map(id => id.trim()));
  return COMPOSIO_INTEGRATIONS.filter(integration => ids.has(integration.id));
}

/** Null unless `EnableComposio` is on and an API key is set; every Composio path treats null as off. */
export async function getComposioConfig(): Promise<ComposioConfig | null> {
  if (!(await isFeatureEnabled('EnableComposio'))) return null;
  const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
  const apiKey = getSettingsValue('composioApiKey', settings)?.trim();
  if (!apiKey) return null;
  const webhookSecret = getSettingsValue('composioWebhookSecret', settings)?.trim();
  const enabledIntegrations = resolveEnabledComposioIntegrations(getSettingsValue('composioEnabledApps', settings));
  return webhookSecret ? { apiKey, webhookSecret, enabledIntegrations } : { apiKey, enabledIntegrations };
}

export const composioCallbackUrl = (state: string): string => {
  const baseUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${baseUrl}/api/integrations/composio/callback?state=${encodeURIComponent(state)}`;
};
