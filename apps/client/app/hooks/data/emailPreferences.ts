import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { isAxiosError } from 'axios';
import type { EmailCategory, EmailPreferencesView } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { getServerErrorField } from '@client/app/utils/error';

export const EMAIL_PREFERENCES_KEY = ['email-preferences'] as const;

/** The JSON shape of EmailPreferencesView: dates arrive as ISO strings. */
export type EmailPreferencesData = Omit<EmailPreferencesView, 'unsubscribedAt' | 'suppression'> & {
  unsubscribedAt?: string;
  suppression?: { reason?: 'bounce' | 'complaint'; at: string };
};

export type EmailPreferencesChange = { category: EmailCategory; subscribed: boolean } | { globalUnsubscribe: false };

const SAVE_ERROR = 'Could not save your email preferences. Try again.';

/** The signed-in user's campaign email preferences (pages/api/email/preferences.ts). */
export function useEmailPreferences(enabled = true) {
  return useQuery({
    queryKey: EMAIL_PREFERENCES_KEY,
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const response = await api.get<{ data: EmailPreferencesData }>('/api/email/preferences');
      return response.data.data;
    },
  });
}

const applyChange = (prefs: EmailPreferencesData, change: EmailPreferencesChange): EmailPreferencesData => {
  if ('globalUnsubscribe' in change) return { ...prefs, globalUnsubscribe: false };
  const others = prefs.unsubscribedCategories.filter(category => category !== change.category);
  return { ...prefs, unsubscribedCategories: change.subscribed ? others : [...others, change.category] };
};

/** Saves one change optimistically; a failure restores the previous state and shows a toast. */
export function useUpdateEmailPreferences() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: EMAIL_PREFERENCES_KEY,
    mutationFn: async (change: EmailPreferencesChange) => {
      const response = await api.patch<{ data: EmailPreferencesData }>('/api/email/preferences', change);
      return response.data.data;
    },
    onMutate: async change => {
      await queryClient.cancelQueries({ queryKey: EMAIL_PREFERENCES_KEY });
      const previous = queryClient.getQueryData<EmailPreferencesData>(EMAIL_PREFERENCES_KEY);
      if (previous) queryClient.setQueryData(EMAIL_PREFERENCES_KEY, applyChange(previous, change));
      return { previous };
    },
    onError: (error, _change, context) => {
      if (context?.previous) queryClient.setQueryData(EMAIL_PREFERENCES_KEY, context.previous);
      // A 409 is a suppression that landed after load; retrying will not help, so show the server's reason.
      const conflict = isAxiosError(error) && error.response?.status === 409 ? getServerErrorField(error) : undefined;
      toast.error(conflict || SAVE_ERROR);
    },
    // Only the last of overlapping saves refetches, so an earlier response cannot undo a later toggle.
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey: EMAIL_PREFERENCES_KEY }) === 1) {
        return queryClient.invalidateQueries({ queryKey: EMAIL_PREFERENCES_KEY });
      }
    },
  });
}
