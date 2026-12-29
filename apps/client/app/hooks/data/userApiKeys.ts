import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import {
  IUserApiKeyDocument,
  IUserApiKeyListItem,
  ApiKeyScopeValue,
  IEmbedBranding,
  API_KEY_TRUST_REQUIRED_ERROR_CODE,
  type ApiKeyRateLimitUsage,
  type ApiKeyExposureCeiling,
  type AdminApiKeyAccess,
  type AdminApiKeyModerationException,
  type AdminApiKeyRequestCounts,
} from '@bike4mind/common';
import type { ApiKeyEligibilityResponse } from '@client/pages/api/user-api-keys/eligibility';
import type { CounterLockoutState } from '@bike4mind/server-utils/utils/apiKeyRateLimitCheck';
import { toast } from 'sonner';

function parseValidationError(error: any): string {
  const errorMessage = error.response?.data?.error;

  if (typeof errorMessage === 'string' && errorMessage.includes(':')) {
    // Parse multiple validation errors separated by commas
    return errorMessage
      .split(', ')
      .map((msg: string) => {
        const [field, ...messageParts] = msg.split(': ');
        console.log(field, messageParts);
        const message = messageParts.join(': ');

        // Format field names nicely (e.g., "rateLimit.requestsPerMinute" -> "Rate limit requests per minute")
        const formattedField = field
          .split('.')
          .map(part => part.replace(/([A-Z])/g, ' $1').toLowerCase())
          .join(' ')
          .replace(/^\w/, c => c.toUpperCase());

        return `${formattedField}: ${message}`;
      })
      .join('\n');
  }

  return errorMessage || error.message || 'An error occurred';
}

type TrustRequiredError = {
  response: { data: { errorCode: typeof API_KEY_TRUST_REQUIRED_ERROR_CODE; error: string } };
};

function isTrustRequiredError(error: unknown): error is TrustRequiredError {
  if (typeof error !== 'object' || error === null || !('response' in error)) return false;
  const { response } = error;
  if (typeof response !== 'object' || response === null || !('data' in response)) return false;
  const { data } = response;
  if (typeof data !== 'object' || data === null) return false;
  return (
    'errorCode' in data &&
    data.errorCode === API_KEY_TRUST_REQUIRED_ERROR_CODE &&
    'error' in data &&
    typeof data.error === 'string'
  );
}

export interface CreateUserApiKeyRequest {
  name: string;
  scopes: ApiKeyScopeValue[];
  expiresAt?: Date;
  rateLimit?: {
    requestsPerMinute: number;
    requestsPerDay: number;
  };
  /** When set, mint an org-billed key charging this organization's credit pool. */
  organizationId?: string;
  /** Embed key (epic #41): the agent to bind, its https origin allow-list, and optional branding. */
  agentId?: string;
  allowedOrigins?: string[];
  branding?: IEmbedBranding;
  /** MCP key: admitted only on routes naming a scope it holds. The ceiling is the widest audience it may publish or share to. */
  explicitScopeOnly?: boolean;
  exposureCeiling?: ApiKeyExposureCeiling;
}

/**
 * Admin-only mint request: the self-service shape plus `preauthorizedLakeIds` (manage-but-not-member
 * session admission, see pages/api/v1/sessions/index.ts). Kept out of `CreateUserApiKeyRequest` so the
 * self-service mint path can't accept this field even at the type level.
 */
export interface AdminCreateUserApiKeyRequest extends CreateUserApiKeyRequest {
  preauthorizedLakeIds?: string[];
  /** Audit reason; the route requires it when any scope is admin-provisioned. */
  reason?: string;
}

/** Configure an existing embed key - only the provided fields change. */
export interface UpdateEmbedKeyRequest {
  keyId: string;
  agentId?: string;
  allowedOrigins?: string[];
  branding?: IEmbedBranding;
  /** Custom MCP connection ids; `[]` clears. Only the key's creator may set them. */
  dataSources?: string[];
}

/** What the PATCH route returns - mirrors the service's `UpdateEmbedKeyResult`, not the full key document. */
export interface UpdateEmbedKeyResponse {
  id: string;
  name: string;
  agentId?: string;
  allowedOrigins?: string[];
  branding?: IEmbedBranding;
}

/** An organization the current user may bill API-key usage to. */
export interface BillingOrganization {
  id: string;
  name: string;
}

export interface CreateUserApiKeyResponse extends IUserApiKeyDocument {
  key: string; // Only returned once during creation
}

export interface RotateUserApiKeyResponse {
  id: string;
  name: string;
  keyPrefix: string;
  key: string; // Only returned once during rotation
  /** Only on a rotation that re-owned the key (the previous owner knew the old secret). */
  callbackSigningSecret?: string;
}

export interface RotateCallbackSigningSecretResponse {
  id: string;
  name: string;
  callbackSigningSecret: string; // Only returned once
  callbackSigningSecretCreatedAt: Date;
}

/**
 * Includes revoked (`disabled`) keys - the management tables render them as a
 * `Revoked` row with the actions disabled, so revocation stays visible instead
 * of the key silently dropping out of the list. Hiding them is a per-table
 * client-side filter (see UserApiKeysTab's Show revoked toggle), deliberately
 * NOT a narrower fetch: every mutation here invalidates the single
 * `['user-api-keys']` entry, so two tables asking for different slices under
 * one key would clobber each other's cache.
 */
export function useGetUserApiKeys() {
  return useQuery<IUserApiKeyListItem[]>({
    queryKey: ['user-api-keys'],
    queryFn: async () => {
      const response = await api.get('/api/user-api-keys', { params: { includeDisabled: true } });
      return response.data;
    },
  });
}

export function useBillingOrganizations() {
  return useQuery<BillingOrganization[]>({
    queryKey: ['user-api-keys', 'billing-organizations'],
    queryFn: async () => {
      const response = await api.get('/api/user-api-keys/billing-organizations');
      return response.data;
    },
  });
}

/** Whether the user may mint a personal (user-billed) key, and whether an org-billed one can still pass. */
export function useApiKeyEligibility() {
  return useQuery<ApiKeyEligibilityResponse>({
    queryKey: ['user-api-keys', 'eligibility'],
    queryFn: async () => {
      const response = await api.get('/api/user-api-keys/eligibility');
      return response.data;
    },
  });
}

export function useCreateUserApiKey({ onSuccess }: { onSuccess?: (result: CreateUserApiKeyResponse) => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<CreateUserApiKeyResponse, Error, CreateUserApiKeyRequest>({
    mutationFn: async data => {
      const response = await api.post('/api/user-api-keys', data);
      return response.data;
    },
    onSuccess: result => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess(result);
    },
    onError: (error: Error) => {
      // Shown verbatim: parseValidationError reshapes any message containing ':' as Zod output.
      toast.error(isTrustRequiredError(error) ? error.response.data.error : parseValidationError(error));
    },
  });
}

export function useRotateUserApiKey({ onSuccess }: { onSuccess?: (result: RotateUserApiKeyResponse) => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<RotateUserApiKeyResponse, Error, string>({
    mutationFn: async keyId => {
      const response = await api.post(`/api/user-api-keys/${keyId}/rotate`);
      return response.data;
    },
    onSuccess: result => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess(result);
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

/** Mints or replaces the key's generation-callback signing secret; same route both ways. */
export function useRotateCallbackSigningSecret({
  onSuccess,
}: { onSuccess?: (result: RotateCallbackSigningSecretResponse) => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<RotateCallbackSigningSecretResponse, Error, string>({
    mutationFn: async keyId => {
      const response = await api.post(`/api/user-api-keys/${keyId}/callback-secret`);
      return response.data;
    },
    onSuccess: result => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess(result);
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

export function useUpdateEmbedKey({ onSuccess }: { onSuccess?: () => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<UpdateEmbedKeyResponse, Error, UpdateEmbedKeyRequest>({
    mutationFn: async ({ keyId, ...data }) => {
      const response = await api.patch(`/api/user-api-keys/${keyId}`, data);
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess();
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

export type SetMonthlySpendCapResponse = { keyId: string; monthlySpendCap: number | null; monthSpentCredits: number };

/** PUT /api/user-api-keys/[id]/spend-cap: sets or clears (null) an MCP key's monthly credit cap. */
export function useSetApiKeyMonthlySpendCap({ onSuccess }: { onSuccess?: () => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<SetMonthlySpendCapResponse, Error, { keyId: string; monthlySpendCap: number | null }>({
    mutationFn: async ({ keyId, monthlySpendCap }) => {
      const response = await api.put(`/api/user-api-keys/${keyId}/spend-cap`, { monthlySpendCap });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess();
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

export function useAdminGenerateApiKey({ onSuccess }: { onSuccess?: (result: CreateUserApiKeyResponse) => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<CreateUserApiKeyResponse, Error, { userId: string; data: AdminCreateUserApiKeyRequest }>({
    mutationFn: async ({ userId, data }) => {
      const response = await api.post(`/api/admin/users/${userId}/generate-api-key`, data);
      return response.data;
    },
    onSuccess: result => {
      // Keep the admin key list coherent when both modals are in play.
      queryClient.invalidateQueries({ queryKey: ['admin', 'user-api-keys'] });
      if (onSuccess) onSuccess(result);
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

/** Response of GET /api/admin/users/[userId]/user-api-keys: the user's keys plus
 * each key's live minute/day rate-limit counters (keyed by key id) - the
 * usage fields on the key doc itself are not maintained. */
export interface AdminUserApiKeysResponse {
  apiKeys: IUserApiKeyDocument[];
  liveUsage: Record<string, ApiKeyRateLimitUsage>;
  /** Requests per key from the usage log; a key with none is absent. */
  requests: Record<string, AdminApiKeyRequestCounts>;
  /** Where the user stands with the API key subscription gate. */
  access: AdminApiKeyAccess;
  /** Keys with a moderation exception, by key id; absent keys have none. */
  moderationExceptions?: Record<string, AdminApiKeyModerationException>;
}

export function useAdminGetUserApiKeys(userId: string | undefined, options?: { refetchInterval?: number }) {
  return useQuery<AdminUserApiKeysResponse>({
    queryKey: ['admin', 'user-api-keys', userId],
    queryFn: async () => {
      const response = await api.get(`/api/admin/users/${userId}/user-api-keys`);
      return response.data;
    },
    enabled: typeof userId === 'string' && userId.length > 0,
    refetchInterval: options?.refetchInterval,
  });
}

/** Response of POST /api/admin/user-api-keys/[id]/reset-rate-limit. Within
 * `lockout`, a `request`/`management` entry is undefined when clearing that
 * specific counter failed - the other counter is still cleared and reported
 * independently. `lockout` itself is optional only for a stale bundled
 * client talking to a server build that predates this field (deploy skew). */
export interface ApiKeyRateLimitResetResponse {
  success: boolean;
  id: string;
  lockout?: {
    request?: CounterLockoutState;
    management?: CounterLockoutState;
  };
}

export function useAdminResetApiKeyRateLimit({ onSuccess }: { onSuccess?: () => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<ApiKeyRateLimitResetResponse, Error, { keyId: string; reason: string }>({
    mutationFn: async ({ keyId, reason }) => {
      const response = await api.post(`/api/admin/user-api-keys/${keyId}/reset-rate-limit`, { reason });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'user-api-keys'] });
      if (onSuccess) onSuccess();
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

/**
 * Permanently remove an already-revoked key's row. The route refuses a key that
 * is still active (409), so the table's delete action stays disabled until the
 * key is revoked - same rule, enforced on both sides.
 */
export function useDeleteUserApiKey({ onSuccess }: { onSuccess?: () => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<void, Error, string>({
    mutationFn: async keyId => {
      await api.delete(`/api/user-api-keys/${keyId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess();
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}

export function useRevokeUserApiKey({ onSuccess }: { onSuccess?: () => void } = {}) {
  const queryClient = useQueryClient();

  return useMutation<void, Error, { keyId: string; reason?: string }>({
    mutationFn: async ({ keyId, reason }) => {
      await api.post(`/api/user-api-keys/${keyId}/revoke`, { reason });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['user-api-keys'] });
      if (onSuccess) onSuccess();
    },
    onError: (error: Error) => {
      toast.error(parseValidationError(error));
    },
  });
}
