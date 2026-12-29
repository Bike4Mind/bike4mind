import type { SignupGrantHoldResponse } from '@bike4mind/common';
import { useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';

/**
 * The review hold on the user's signup credits, asked for only while part of the signup tranche is unpaid. A
 * reduced signup looks the same from the client and gets no hold back. `isChecking` is true until the first answer;
 * `isError` means there is none, so a null `hold` is unknown.
 */
export const useSignupGrantHold = () => {
  const grant = useUser(s => s.currentUser?.signupGrant);
  const userId = useUser(s => s.currentUser?.id);
  const enabled = grant?.stage === 'signup' && grant.creditsReleased < grant.signupCredits;
  const query = useQuery({
    // The released amount is in the key, so a payout pushed to the client asks again.
    queryKey: ['users', 'me', 'signup-grant-hold', userId, grant?.creditsReleased],
    queryFn: async () => (await api.get<SignupGrantHoldResponse>('/api/users/me/signup-grant-hold')).data,
    enabled,
  });
  return {
    hold: enabled ? (query.data?.hold ?? null) : null,
    isChecking: enabled && query.isLoading,
    isError: enabled && query.isLoadingError,
  };
};
