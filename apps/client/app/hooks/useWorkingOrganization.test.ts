// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({
  query: { data: undefined as { id: string; name: string }[] | undefined, isLoading: false, isError: false },
  refetch: vi.fn(),
}));
vi.mock('@client/app/hooks/data/organizations', () => ({
  useGetUserOrganizations: () => ({ ...h.query, refetch: h.refetch }),
}));

import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { useUser } from '@client/app/contexts/UserContext';
import { useWorkingOrganization } from './useWorkingOrganization';

const ACME = { id: 'org-acme', name: 'Acme' };
const ZEBRA = { id: 'org-zebra', name: 'Zebra' };
const select = (id: string, personal = false) =>
  useSelectedAccount.setState({ selectedAccount: { id, name: id, personal, credits: 0 } });
const read = (owningOrgId?: string) => renderHook(() => useWorkingOrganization(owningOrgId)).result.current;

beforeEach(() => {
  h.query = { data: [ZEBRA, ACME], isLoading: false, isError: false };
  act(() => useUser.setState({ currentUser: { id: 'u1', organizationId: ACME.id } as never }));
});
afterEach(() => {
  act(() => {
    useSelectedAccount.setState({ selectedAccount: null });
    useUser.setState({ currentUser: null });
  });
});

describe('useWorkingOrganization', () => {
  it('uses the selected organization even when it is not the saved payer, and lists them all by name', () => {
    select(ZEBRA.id);
    const result = read();
    expect(result.organization).toEqual(ZEBRA);
    expect(result.organizations).toEqual([ACME, ZEBRA]);
  });

  it('has the user pick when Personal is selected and they are in several', () => {
    select('u1', true);
    expect(read()).toMatchObject({ organization: null, working: { status: 'ask' } });
  });

  it('uses the only organization when Personal is selected', () => {
    h.query.data = [ACME];
    select('u1', true);
    expect(read().organization).toEqual(ACME);
  });

  it('reports an owning organization the user is not in instead of another one', () => {
    select(ACME.id);
    expect(read('org-left')).toMatchObject({ organization: null, working: { status: 'not_member' } });
  });

  it('reports a failed first load, and keeps the last list when a refresh fails', () => {
    h.query = { data: undefined, isLoading: false, isError: true };
    expect(read().isError).toBe(true);
    h.query = { data: [ACME], isLoading: false, isError: true };
    expect(read()).toMatchObject({ isError: false, organization: ACME });
  });

  describe('resolveOrganizationId', () => {
    it('answers from the loaded list', async () => {
      select(ZEBRA.id);
      await expect(read().resolveOrganizationId()).resolves.toBe(ZEBRA.id);
      expect(h.refetch).not.toHaveBeenCalled();
    });

    it('waits for the list when it has not loaded', async () => {
      h.query = { data: undefined, isLoading: true, isError: false };
      h.refetch.mockResolvedValueOnce({ data: [ACME] });
      select('u1', true);
      await expect(read().resolveOrganizationId()).resolves.toBe(ACME.id);
    });

    it('names the selected organization when the list cannot be loaded', async () => {
      h.query = { data: undefined, isLoading: false, isError: true };
      h.refetch.mockResolvedValue({ data: undefined });
      select(ZEBRA.id);
      await expect(read().resolveOrganizationId()).resolves.toBe(ZEBRA.id);
      select('u1', true);
      await expect(read().resolveOrganizationId()).resolves.toBeUndefined();
    });
  });
});
