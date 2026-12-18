import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { UserEditableEmailCategory } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';

/** Mirrors EmailPreferencesResponse in pages/api/users/me/email-preferences.ts. */
export interface EmailPreferences {
  globalUnsubscribe: boolean;
  unsubscribedCategories: UserEditableEmailCategory[];
  suppressed: boolean;
  categories: UserEditableEmailCategory[];
}

export type EmailPreferencesUpdate =
  { category: UserEditableEmailCategory; subscribed: boolean } | { globalUnsubscribe: boolean };

export const EMAIL_PREFERENCES_KEY = ['emailPreferences'] as const;
const ENDPOINT = '/api/users/me/email-preferences';

export function useEmailPreferences() {
  const impersonating = useAccessToken(s => s.impersonating);
  return useQuery({
    queryKey: EMAIL_PREFERENCES_KEY,
    enabled: !impersonating,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => (await api.get<EmailPreferences>(ENDPOINT)).data,
  });
}

export function useUpdateEmailPreferences() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (update: EmailPreferencesUpdate) => (await api.patch<EmailPreferences>(ENDPOINT, update)).data,
    onSuccess: data => {
      queryClient.setQueryData(EMAIL_PREFERENCES_KEY, data);
    },
    onError: () => {
      toast.error('Could not update your email preferences');
      queryClient.invalidateQueries({ queryKey: EMAIL_PREFERENCES_KEY });
    },
  });
}
