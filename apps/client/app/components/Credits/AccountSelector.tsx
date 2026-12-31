import { useLLM } from '@client/app/contexts/LLMContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetUserOrganizations } from '@client/app/hooks/data/organizations';
import { useMemo, useEffect, useCallback } from 'react';
import { savePayerChoice } from './savePayerChoice';
import { type Account, useSelectedAccount } from './selectedAccountStore';

export { useSelectedAccount };

/**
 * Account list and selection logic behind the account selector: the cards at the top of the profile
 * menu (ProfileMenu's AccountCard) where a user picks personal or organization credits. The mounted
 * caller runs the sync effects, so the LLM organizationId stays in step with the persisted selected
 * account across reloads.
 */
export const useAccounts = () => {
  const { selectedAccount, setSelectedAccount: setSelectedAccountStore } = useSelectedAccount();
  const { currentUser } = useUser();
  const {
    data: organizations,
    refetch: refetchOrganizations,
    isSuccess: orgsLoaded,
  } = useGetUserOrganizations(currentUser?.id);
  const setLLM = useLLM(s => s.setLLM);

  const setSelectedAccount = useCallback(
    (account: Account | null) => {
      setSelectedAccountStore(account);
      setLLM({ organizationId: account && !account.personal ? account.id : null });
    },
    [setSelectedAccountStore, setLLM]
  );

  const accounts = useMemo(() => {
    const allAccounts: Account[] = [];

    // Add personal account
    if (currentUser) {
      allAccounts.push({
        id: currentUser.id,
        name: `${currentUser.name} (Personal)`,
        personal: true,
        credits: currentUser.currentCredits || 0,
      });
    }

    // Add organization accounts
    if (organizations) {
      organizations.forEach(org => {
        allAccounts.push({
          id: org.id,
          name: org.name,
          personal: false,
          credits: org.currentCredits || 0,
          seats: org.seats,
        });
      });
    }

    return allAccounts;
  }, [currentUser, organizations]);

  // Only label accounts (Personal)/(Team) once there's more than one to disambiguate -
  // the "(Personal)" suffix is meaningless to a fresh user with only their own account.
  const showAccountType = accounts.length > 1;

  // The user's own pick, so it also becomes their saved payer. The effects below use setSelectedAccount:
  // saving their automatic Personal default would end an organization's cover for a member who never chose.
  // A lone card, or Personal shown before the organizations load, is not a pick for the same reason.
  const isChoice = orgsLoaded && accounts.length > 1;
  const chooseAccount = useCallback(
    (account: Account) => {
      setSelectedAccount(account);
      if (currentUser && isChoice) void savePayerChoice(currentUser.id, account.personal ? null : account.id);
    },
    [setSelectedAccount, currentUser, isChoice]
  );

  // On mount, re-sync LLM organizationId from the persisted selectedAccount.
  // useSelectedAccount uses Zustand persist so it survives page reload,
  // but useLLM is not persisted - organizationId would be null after reload,
  // causing the backend to use personal credits even when an org account is selected.
  useEffect(() => {
    const { selectedAccount: persisted } = useSelectedAccount.getState();
    setLLM({ organizationId: persisted && !persisted.personal ? persisted.id : null });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Set personal account as default when no account is selected, or when the previously
  // selected account no longer exists in available accounts.
  useEffect(() => {
    if (accounts.length === 0) return;

    const selectionMissing = !!selectedAccount && !accounts.find(account => account.id === selectedAccount.id);
    // A persisted Team selection is briefly "missing" on hard reload because org accounts
    // load after first paint - resetting then would wipe it every reload. Only treat
    // a missing selection as genuinely gone (e.g. the user left the org) once orgs resolved.
    if (selectionMissing && !orgsLoaded) return;

    const needsDefault = !selectedAccount || selectionMissing;
    if (needsDefault) {
      const personalAccount = accounts.find(account => account.personal);
      if (personalAccount) {
        setSelectedAccount(personalAccount);
      }
    }
  }, [accounts, selectedAccount, setSelectedAccount, orgsLoaded]);

  // Update selected account if it exists in accounts but data has changed
  // (e.g. credits fluctuate, or the user or team is renamed). Comparing name too
  // keeps the team name on the sidebar chip and in payer notes in sync after a
  // rename - otherwise they show the stale persisted name until credits change.
  useEffect(() => {
    if (selectedAccount) {
      const updatedAccount = accounts.find(account => account.id === selectedAccount.id);
      if (
        updatedAccount &&
        (updatedAccount.credits !== selectedAccount.credits ||
          updatedAccount.name !== selectedAccount.name ||
          updatedAccount.seats !== selectedAccount.seats)
      ) {
        setSelectedAccount(updatedAccount);
      }
    }
  }, [accounts, selectedAccount, setSelectedAccount]);

  return { accounts, selectedAccount, chooseAccount, showAccountType, refetchOrganizations };
};
