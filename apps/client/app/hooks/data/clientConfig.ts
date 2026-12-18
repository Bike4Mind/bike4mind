import { useQuery } from '@tanstack/react-query';
import type { ClientConfigPublic, ClientConfigResponse } from '@bike4mind/common';
import type { ServerConfigPublic } from '@pages/api/settings/serverConfigPublic';
import { api } from '@client/app/contexts/ApiContext';
import { useIsFullyAuthenticated } from '@client/app/hooks/useAccessToken';
import { isMfaEnrollmentRequired } from '@client/app/utils/mfaEnrollmentInterceptor';

export const clientConfigQuery = {
  queryKey: ['client-config'] as const,
  queryFn: async () => (await api.get<ClientConfigResponse>('/api/v1/client-config')).data,
  staleTime: 5 * 60 * 1000,
  refetchOnWindowFocus: false,
  retry: (failureCount: number, error: unknown) => {
    const status = (error as { response?: { status?: number } })?.response?.status;
    const permanentClientError =
      status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
    return !permanentClientError && !isMfaEnrollmentRequired(error) && failureCount < 3;
  },
};

export function useClientConfig() {
  const enabled = useIsFullyAuthenticated();
  return useQuery({ ...clientConfigQuery, enabled });
}

/** Pre-login config in the legacy camelCase shape; the persisted cache entry and every reader keep that shape. */
export const publicConfigQuery = {
  queryKey: ['server-config-public'] as const,
  queryFn: async () => toPublicConfig((await api.get<ClientConfigPublic>('/api/v1/client-config/public')).data),
  staleTime: 5 * 60 * 1000,
  refetchOnWindowFocus: false,
};

export function toPublicConfig(config: ClientConfigPublic): ServerConfigPublic {
  return {
    apiUrl: config.api_url,
    defaultTheme: config.default_theme,
    allowOpenRegistration: config.allow_open_registration,
    pyodideBaseUrl: config.pyodide_base_url,
    allowTrustedDevices: config.allow_trusted_devices,
    turnstileSiteKey: config.turnstile_site_key,
    appleSignInEnabled: config.apple_sign_in_enabled,
    supportEmail: config.support_email,
  };
}
