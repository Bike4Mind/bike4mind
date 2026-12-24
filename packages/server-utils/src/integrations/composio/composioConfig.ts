import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { isFeatureEnabled } from '../../middlewares/featureFlag';

export interface ComposioConfig {
  apiKey: string;
  webhookSecret?: string;
}

/** Null unless `EnableComposio` is on and an API key is set; every Composio path treats null as off. */
export async function getComposioConfig(): Promise<ComposioConfig | null> {
  if (!(await isFeatureEnabled('EnableComposio'))) return null;
  const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
  const apiKey = getSettingsValue('composioApiKey', settings)?.trim();
  if (!apiKey) return null;
  const webhookSecret = getSettingsValue('composioWebhookSecret', settings)?.trim();
  return webhookSecret ? { apiKey, webhookSecret } : { apiKey };
}

export const composioCallbackUrl = (state: string): string => {
  const baseUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${baseUrl}/api/integrations/composio/callback?state=${encodeURIComponent(state)}`;
};
