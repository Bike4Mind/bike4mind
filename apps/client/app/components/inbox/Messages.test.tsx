import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';
import Messages from './Messages';

const h = vi.hoisted(() => ({
  inbox: [] as Record<string, unknown>[],
  isLoading: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector?: (s: { currentUser: { id: string } }) => unknown) => {
    const state = { currentUser: { id: 'owner1' } };
    return selector ? selector(state) : state;
  },
}));
vi.mock('@client/app/hooks/data/inbox', () => ({
  useGetInbox: () => ({ data: h.inbox, isLoading: h.isLoading }),
  useReadInboxItems: () => ({ mutate: vi.fn() }),
  useSendInboxitem: () => ({ mutate: vi.fn() }),
  useDeleteInbox: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

describe('Messages', () => {
  it('lists an org alert from SYSTEM and opens it without a Reply action', () => {
    h.inbox = [
      {
        id: 'alert1',
        userId: 'SYSTEM',
        receiverId: 'owner1',
        type: 'common',
        title: 'Acme: budget alert',
        message: 'Acme has used 80% of its 10,000 credit monthly budget.',
        createdAt: new Date(),
        readAt: null,
      },
    ];
    render(<Messages />, { wrapper: TestWrapper });

    fireEvent.click(screen.getByText('Acme: budget alert'));

    // Once in the list preview, once in the opened message.
    expect(screen.getAllByText('Acme has used 80% of its 10,000 credit monthly budget.')).toHaveLength(2);
    expect(screen.queryByTestId('inbox-message-reply-btn')).toBeNull();
  });

  it('still offers Reply on a message from a person', () => {
    h.inbox = [
      {
        id: 'msg1',
        userId: 'u2',
        sender: { id: 'u2', name: 'Pat' },
        receiverId: 'owner1',
        type: 'common',
        title: 'Hello there',
        message: 'Hi',
        createdAt: new Date(),
        readAt: null,
      },
    ];
    render(<Messages />, { wrapper: TestWrapper });

    fireEvent.click(screen.getByText('Hello there'));

    expect(screen.getByTestId('inbox-message-reply-btn')).toBeTruthy();
  });

  it.each([
    [[], '0 people \u00b7 0 messages'],
    [
      [{ id: 'm1', userId: 'u2', sender: { id: 'u2', name: 'Pat' }, type: 'common', title: 'Hi', message: 'Hi' }],
      '1 person \u00b7 1 message',
    ],
  ])('words the header summary for %j', (items, expected) => {
    h.inbox = items as Record<string, unknown>[];
    render(<Messages />, { wrapper: TestWrapper });
    expect(screen.getByTestId('inbox-messages-summary')).toHaveTextContent(expected);
  });
});

describe('Messages - dialog semantics', () => {
  it('exposes the opened message as a modal dialog named after its title', () => {
    h.inbox = [
      {
        id: 'msg1',
        userId: 'u2',
        sender: { id: 'u2', name: 'Pat' },
        receiverId: 'owner1',
        type: 'common',
        title: 'Hello there',
        message: 'Hi',
        createdAt: new Date(),
        readAt: null,
      },
    ];
    render(<Messages />, { wrapper: TestWrapper });

    fireEvent.click(screen.getByText('Hello there'));

    expect(screen.getByRole('dialog', { name: /^Message from/ })).toHaveAttribute('aria-modal', 'true');
  });

  it('exposes the send-message modal as a modal dialog named after its title', () => {
    h.inbox = [];
    render(<Messages />, { wrapper: TestWrapper });

    fireEvent.click(screen.getByTestId('inbox-messages-add-btn'));

    expect(screen.getByRole('dialog', { name: 'inbox.sendMessage' })).toHaveAttribute('aria-modal', 'true');
  });
});

describe('Messages - search with no matches', () => {
  const twoMessages = [
    { id: 'm1', userId: 'u2', sender: { id: 'u2', name: 'Pat' }, type: 'common', title: 'Hello there', message: 'Hi' },
    { id: 'm2', userId: 'u3', sender: { id: 'u3', name: 'Sam' }, type: 'common', title: 'Lunch?', message: 'Noon' },
  ];
  // A non-SYSTEM item whose sender did not populate is never listed.
  const senderless = { id: 'm3', userId: 'u4', type: 'common', title: 'Orphan', message: 'Lost' };

  const search = (query: string) => {
    fireEvent.click(screen.getByTestId('SearchRoundedIcon').closest('button')!);
    fireEvent.change(screen.getByPlaceholderText('Search messages'), { target: { value: query } });
  };
  const summary = () => screen.getByTestId('inbox-messages-summary').textContent;
  // Built at runtime: prettier rewrites a '\u00b7' escape into the literal character.
  const DOT = String.fromCharCode(0xb7);

  it('says which query matched nothing and counts the filtered list in the header', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });

    search('  no-such-message-xyz  ');

    expect(screen.getByRole('status')).toHaveTextContent('No messages match "no-such-message-xyz"');
    expect(summary()).toBe(`2 people ${DOT} 0 of 2 messages`);
    expect(screen.queryByText('Hello there')).toBeNull();
  });

  it('counts a partial match as K of M and lists only the matches', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });

    search('hello');

    expect(summary()).toBe(`2 people ${DOT} 1 of 2 messages`);
    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(screen.getByText('Hello there')).toBeTruthy();
    expect(screen.queryByText('Lunch?')).toBeNull();
  });

  it('treats a whitespace-only query as no search', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });

    search('   ');

    expect(summary()).toBe(`2 people ${DOT} 2 messages`);
    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
  });

  it('restores the full list and refocuses the field when the search is cleared', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });
    search('no-such-message-xyz');

    fireEvent.click(screen.getByTestId('inbox-messages-clear-search-btn'));

    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(screen.getByText('Hello there')).toBeTruthy();
    expect(screen.getByText('Lunch?')).toBeTruthy();
    expect(summary()).toBe(`2 people ${DOT} 2 messages`);
    const input = screen.getByPlaceholderText('Search messages');
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
  });

  it('leaves messages with no populated sender out of the header count', () => {
    h.inbox = [...twoMessages, senderless];
    render(<Messages />, { wrapper: TestWrapper });
    expect(summary()).toBe(`2 people ${DOT} 2 messages`);

    search('o');
    expect(summary()).toBe(`2 people ${DOT} 2 of 2 messages`);
  });

  it('shows no empty state when only hidden messages exist and nothing is searched', () => {
    h.inbox = [senderless];
    render(<Messages />, { wrapper: TestWrapper });

    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
  });

  // Guard test: react-query reports no data while the first load is in flight.
  it('shows the spinner, not the no-matches state, while the inbox is loading', () => {
    h.inbox = undefined as unknown as Record<string, unknown>[];
    h.isLoading = true;
    try {
      render(<Messages />, { wrapper: TestWrapper });
      search('no-such-message-xyz');

      expect(screen.getByRole('progressbar')).toBeTruthy();
      expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    } finally {
      h.isLoading = false;
    }
  });

  // Guard test: the unfiltered empty placeholder and header are unchanged.
  it('keeps the plain empty-inbox placeholder when there are no messages at all', () => {
    h.inbox = [];
    render(<Messages />, { wrapper: TestWrapper });
    search('anything');

    expect(screen.getByText('inbox.noMessages')).toBeTruthy();
    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(summary()).toBe(`0 people ${DOT} 0 messages`);
  });
});
