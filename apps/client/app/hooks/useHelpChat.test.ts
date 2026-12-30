import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { useHelpChat } from './useHelpChat';

afterEach(() => {
  vi.restoreAllMocks();
  useSelectedAccount.setState({ selectedAccount: null });
  useHelpChat.getState().clearMessages();
});

describe('useHelpChat', () => {
  it('names the selected account as the payer of a help message', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ response: 'Hi' }));
    useSelectedAccount.setState({ selectedAccount: { id: 'org-1', name: 'Team', personal: false, credits: 5 } });

    await useHelpChat.getState().sendMessage('How do I create a notebook?');

    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('/api/help/chat', expect.anything());
    expect(new Headers(fetchSpy.mock.calls[0][1]?.headers).get('X-Billing-Account')).toBe('org-1');
  });
});
