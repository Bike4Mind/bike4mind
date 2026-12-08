import { api } from '@client/app/contexts/ApiContext';
import type { DelegatedInviteState, DelegatedSendResult } from '@bike4mind/common';

export type DelegatedAssignmentRow = {
  id: string;
  package: { id: string; name: string; tags: string[] };
  pendingCap: number;
  pendingCount: number;
};

export type DelegatedInviteRow = {
  id: string;
  email: string | null;
  state: DelegatedInviteState;
  grantPackageId: string | null;
  packageName: string | null;
  sentByAdmin: boolean;
  createdAt: string;
  expiresAt: string | null;
};

export type DelegatedSendResponse = { results: DelegatedSendResult[]; pendingCount?: number; pendingCap?: number };

export type AdminInviterAssignment = {
  id: string;
  userId: string;
  grantPackageId: string;
  pendingCap: number;
  addressBudget: number;
  pendingCount: number;
  redeemedCount: number;
  packageName: string | null;
  user: { id: string; email: string | null; name: string | null } | null;
  revokedAt?: string | null;
};

export type ApplyPackageResult = { applied: true; credits: number; tags: string[]; storageLimitMb: number };

export async function fetchMyDelegatedAssignments(): Promise<DelegatedAssignmentRow[]> {
  return (await api.get<{ data: DelegatedAssignmentRow[] }>('/api/reg-invites/delegated/assignments')).data.data;
}

export async function fetchMyDelegatedInvites(): Promise<DelegatedInviteRow[]> {
  return (await api.get<{ data: DelegatedInviteRow[] }>('/api/reg-invites/delegated/mine')).data.data;
}

export async function sendDelegatedInvites(body: {
  grantPackageId: string;
  emails: string[];
  message?: string;
}): Promise<DelegatedSendResponse> {
  return (await api.post<DelegatedSendResponse>('/api/reg-invites/delegated/send', body)).data;
}

export async function cancelDelegatedInvite(id: string): Promise<void> {
  await api.post(`/api/reg-invites/delegated/${encodeURIComponent(id)}/cancel`);
}

export async function resendDelegatedInvite(id: string): Promise<void> {
  await api.post(`/api/reg-invites/delegated/${encodeURIComponent(id)}/resend`);
}

export async function fetchAdminInviterAssignments(): Promise<AdminInviterAssignment[]> {
  return (await api.get<{ data: AdminInviterAssignment[] }>('/api/admin/delegated-invites/assignments')).data.data;
}

export async function assignInviterPackage(body: {
  userId: string;
  grantPackageId: string;
  pendingCap?: number;
}): Promise<void> {
  await api.post('/api/admin/delegated-invites/assignments', body);
}

export async function updateInviterAssignment(
  id: string,
  body: { pendingCap?: number; addressBudget?: number; reason: string }
): Promise<void> {
  await api.patch(`/api/admin/delegated-invites/assignments/${encodeURIComponent(id)}`, body);
}

export async function revokeInviterAssignment(id: string): Promise<void> {
  await api.delete(`/api/admin/delegated-invites/assignments/${encodeURIComponent(id)}`);
}

export async function adminSendDelegatedInvites(body: {
  grantPackageId: string;
  emails: string[];
  onBehalfOfUserId?: string;
  landingPath?: string;
}): Promise<{ results: DelegatedSendResult[] }> {
  return (await api.post<{ results: DelegatedSendResult[] }>('/api/admin/delegated-invites/send', body)).data;
}

export async function applyPackageToExistingUser(body: {
  userId: string;
  grantPackageId: string;
  reason: string;
}): Promise<ApplyPackageResult> {
  return (await api.post<ApplyPackageResult>('/api/admin/delegated-invites/apply-to-existing', body)).data;
}
