import { useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import type { EmailPreferencesView } from '@bike4mind/common';

export const adminUserEmailPreferencesKey = (userId: string) =>
  ['admin', 'users', userId, 'email-preferences'] as const;

/** A user's campaign email preferences; null when the user has no email address. Dates arrive as ISO strings. */
export const useAdminUserEmailPreferences = (userId: string) =>
  useQuery({
    queryKey: adminUserEmailPreferencesKey(userId),
    queryFn: async (): Promise<EmailPreferencesView | null> =>
      (
        await api.get<{ data: EmailPreferencesView | null }>(
          `/api/admin/users/${encodeURIComponent(userId)}/email-preferences`
        )
      ).data.data,
    staleTime: 1000 * 30,
  });
