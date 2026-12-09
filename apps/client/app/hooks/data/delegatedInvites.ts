import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  adminSendDelegatedInvites,
  applyPackageToExistingUser,
  assignInviterPackage,
  cancelDelegatedInvite,
  fetchAdminInviterAssignments,
  fetchMyDelegatedAssignments,
  fetchMyDelegatedInvites,
  resendDelegatedInvite,
  revokeInviterAssignment,
  sendDelegatedInvites,
  updateInviterAssignment,
} from '@client/app/utils/delegatedInviteAPICalls';

export const MY_DELEGATED_ASSIGNMENTS_KEY = ['delegated-invites', 'assignments'] as const;
export const MY_DELEGATED_INVITES_KEY = ['delegated-invites', 'mine'] as const;
export const ADMIN_INVITER_ASSIGNMENTS_KEY = ['admin', 'delegated-invites', 'assignments'] as const;

/** Rows only for a user who holds a live assignment; an empty list keeps the modal on standard referrals. */
export function useMyDelegatedAssignments(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: MY_DELEGATED_ASSIGNMENTS_KEY,
    queryFn: fetchMyDelegatedAssignments,
    enabled: options.enabled,
    retry: false,
    staleTime: 1000 * 30,
  });
}

export function useMyDelegatedInvites(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: MY_DELEGATED_INVITES_KEY,
    queryFn: fetchMyDelegatedInvites,
    enabled: options.enabled,
    retry: false,
  });
}

const useRefreshMine = () => {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: MY_DELEGATED_ASSIGNMENTS_KEY }),
      queryClient.invalidateQueries({ queryKey: MY_DELEGATED_INVITES_KEY }),
    ]);
};

export function useSendDelegatedInvites() {
  const refresh = useRefreshMine();
  return useMutation({ mutationFn: sendDelegatedInvites, onSettled: () => void refresh() });
}

export function useCancelDelegatedInvite() {
  const refresh = useRefreshMine();
  return useMutation({ mutationFn: cancelDelegatedInvite, onSettled: () => void refresh() });
}

export function useResendDelegatedInvite() {
  const refresh = useRefreshMine();
  return useMutation({ mutationFn: resendDelegatedInvite, onSettled: () => void refresh() });
}

export function useAdminInviterAssignments() {
  return useQuery({ queryKey: ADMIN_INVITER_ASSIGNMENTS_KEY, queryFn: fetchAdminInviterAssignments });
}

const useRefreshAdminAssignments = () => {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ADMIN_INVITER_ASSIGNMENTS_KEY });
};

export function useAssignInviterPackage() {
  const refresh = useRefreshAdminAssignments();
  return useMutation({ mutationFn: assignInviterPackage, onSuccess: () => void refresh() });
}

export function useUpdateInviterAssignment() {
  const refresh = useRefreshAdminAssignments();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; pendingCap?: number; addressBudget?: number; reason: string }) =>
      updateInviterAssignment(id, body),
    onSuccess: () => void refresh(),
  });
}

export function useRevokeInviterAssignment() {
  const refresh = useRefreshAdminAssignments();
  return useMutation({ mutationFn: revokeInviterAssignment, onSuccess: () => void refresh() });
}

export function useAdminSendDelegatedInvites() {
  return useMutation({ mutationFn: adminSendDelegatedInvites });
}

export function useApplyPackageToExistingUser() {
  return useMutation({ mutationFn: applyPackageToExistingUser });
}
