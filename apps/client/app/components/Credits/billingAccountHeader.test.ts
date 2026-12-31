import { afterEach, describe, expect, it } from 'vitest';
import type { InternalAxiosRequestConfig } from 'axios';
import { api } from '@client/app/contexts/apiClient';
import { billingAccountHeaders } from './billingAccountHeader';
import { type Account, useSelectedAccount } from './selectedAccountStore';

const PERSONAL: Account = { id: 'user-1', name: 'Me', personal: true, credits: 5 };
const TEAM: Account = { id: 'org-1', name: 'Team', personal: false, credits: 5 };

const sentHeader = async () => {
  let sent: InternalAxiosRequestConfig | undefined;
  await api.post(
    '/api/ai/optimize-input',
    {},
    {
      adapter: async config => {
        sent = config;
        return { data: null, status: 200, statusText: 'OK', headers: {}, config };
      },
    }
  );
  return sent?.headers.get('x-billing-account') ?? undefined;
};

afterEach(() => useSelectedAccount.getState().setSelectedAccount(null));

describe('the selected account on outgoing requests', () => {
  it.each([
    ['Personal', PERSONAL, 'personal'],
    ['a team', TEAM, 'org-1'],
    ['nothing', null, undefined],
  ])('names %s', async (_label, account, expected) => {
    useSelectedAccount.getState().setSelectedAccount(account);
    expect(Object.values(billingAccountHeaders())[0]).toBe(expected);
    expect(await sentHeader()).toBe(expected);
  });

  it('is read when the request is sent, so a switch applies to the next one', async () => {
    useSelectedAccount.getState().setSelectedAccount(TEAM);
    expect(await sentHeader()).toBe('org-1');
    useSelectedAccount.getState().setSelectedAccount(PERSONAL);
    expect(await sentHeader()).toBe('personal');
  });
});
