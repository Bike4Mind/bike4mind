import { api } from '@client/app/contexts/ApiContext';
import type {
  CreateGrantPackageInput,
  GrantPackageReasonPolicy,
  IGrantPackageDocument,
  IPartnerSignupRuleDocument,
  IRegInviteDocument,
  PaginatedResponse,
  UpdateGrantPackageInput,
} from '@bike4mind/common';

const BASE = '/api/admin/grant-packages';

export const GRANT_PACKAGES_QUERY_KEY = 'admin-grant-packages';

/** Present only when the list is fetched with `usage: true`. nextCodeExpiry is an ISO string or null. */
export type GrantPackageUsage = {
  codes: number;
  activeCodes: number;
  nextCodeExpiry: string | null;
  partnerDomains: number;
  enabledPartnerDomains: number;
};

export type GrantPackageRow = IGrantPackageDocument & { redeemedToday: number; usage?: GrantPackageUsage };

export type GrantPackageList = PaginatedResponse<GrantPackageRow> & { reasonPolicy: GrantPackageReasonPolicy };

export type GrantPackageStatusFilter = 'active' | 'inactive' | 'all';

export const fetchGrantPackages = async ({
  usage,
  ...params
}: {
  page?: number;
  limit?: number;
  usage?: boolean;
  status?: GrantPackageStatusFilter;
}) => {
  const response = await api.get<GrantPackageList>(BASE, { params: usage ? { ...params, usage: '1' } : params });
  return response.data;
};

export const createGrantPackage = async (data: CreateGrantPackageInput & { reason?: string }) => {
  const response = await api.post<IGrantPackageDocument>(BASE, data);
  return response.data;
};

export const updateGrantPackage = async (id: string, data: UpdateGrantPackageInput & { reason?: string }) => {
  const response = await api.patch<IGrantPackageDocument>(`${BASE}/${id}`, data);
  return response.data;
};

export const deleteGrantPackage = async (id: string, reason: string) => {
  await api.delete(`${BASE}/${id}`, { data: { reason } });
};

export type GrantPackageLinkPage<T> = { data: T[]; truncated: boolean };

/** Codes and partner signup rules linked to one package, newest first. */
export type GrantPackageLinks = {
  invites: GrantPackageLinkPage<IRegInviteDocument>;
  partnerRules: GrantPackageLinkPage<IPartnerSignupRuleDocument>;
};

export const grantPackageLinksQueryKey = (id: string) => [GRANT_PACKAGES_QUERY_KEY, id, 'links'] as const;

export const fetchGrantPackageLinks = async (id: string) => {
  const response = await api.get<GrantPackageLinks>(`${BASE}/${id}/links`);
  return response.data;
};
