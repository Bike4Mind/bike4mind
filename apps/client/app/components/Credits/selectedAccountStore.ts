import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { onIdentityReset, SELECTED_ACCOUNT_STORAGE_KEY } from '@client/app/utils/identityScopedStorage';

export type Account = {
  id: string;
  name: string;
  personal: boolean;
  credits: number;
  /** Team accounts only. */
  seats?: number;
};

// The app's only choice of who pays (personal credits or an organization), set from the profile menu.
// Read it here instead of adding another payer or credit-source control.
// Apart from AccountSelector so data hooks (useModelInfo) can read it without importing LLMContext.
interface SelectedAccountStore {
  selectedAccount: Account | null;
  setSelectedAccount: (account: Account | null) => void;
}

export const useSelectedAccount = create<SelectedAccountStore>()(
  persist(
    set => ({
      selectedAccount: null,
      setSelectedAccount: account => set({ selectedAccount: account }),
    }),
    {
      name: SELECTED_ACCOUNT_STORAGE_KEY,
    }
  )
);

onIdentityReset(() => useSelectedAccount.getState().setSelectedAccount(null));
