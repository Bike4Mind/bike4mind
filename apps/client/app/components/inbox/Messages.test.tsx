import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { InboxType, type IInboxDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  inbox: [] as Record<string, unknown>[],
  isLoading: false,
}));

vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ history: { push: h.push } }) }));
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

import Messages, { InboxDisplayModal } from './Messages';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const item = (overrides: Partial<IInboxDocument> = {}) =>
  ({
    id: 'i1',
    userId: 'SYSTEM',
    receiverId: 'me',
    type: InboxType.LOOP,
    title: 'Loop "Digest" paused',
    message: 'Out of credits',
    readAt: null,
    deletedAt: null,
    link: '/loops/abc?run=exec-1',
    ...overrides,
  }) as IInboxDocument;

const renderModal = (inbox: IInboxDocument, onClose = vi.fn(), onReply = vi.fn()) => {
  render(
    <TestWrapper>
      <InboxDisplayModal
        open
        inbox={inbox}
        onClose={onClose}
        onReply={onReply}
        showReplyInput={false}
        replyMessage=""
        onReplyMessageChange={vi.fn()}
        onReplySubmit={vi.fn()}
        onReplyCancel={vi.fn()}
        sendLoading={false}
      />
    </TestWrapper>
  );
  return { onClose, onReply };
};

beforeEach(() => vi.clearAllMocks());

describe('InboxDisplayModal', () => {
  it('offers Open and no Reply on a linked SYSTEM notice, and Open closes then navigates', () => {
    const { onClose } = renderModal(item());
    expect(screen.queryByTestId('inbox-message-reply-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-open-link-btn'));
    expect(onClose).toHaveBeenCalled();
    expect(h.push).toHaveBeenCalledWith('/loops/abc?run=exec-1');
  });

  it('offers Reply and no Open on a user message', () => {
    renderModal(item({ userId: 'friend', link: undefined }));
    expect(screen.getByTestId('inbox-message-reply-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('inbox-open-link-btn')).toBeNull();
  });

  it('ignores a link that is not app-relative', () => {
    renderModal(item({ link: '//evil.example/x' }));
    expect(screen.queryByTestId('inbox-open-link-btn')).toBeNull();
  });
});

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

describe('Messages - header button names', () => {
  it('names the search and new-message icon buttons', () => {
    h.inbox = [];
    render(<Messages />, { wrapper: TestWrapper });

    expect(screen.getByRole('button', { name: 'Search messages' })).toBe(
      screen.getByTestId('inbox-messages-search-btn')
    );
    expect(screen.getByRole('button', { name: 'New message' })).toBe(screen.getByTestId('inbox-messages-add-btn'));
  });

  it('reports whether the search field is shown on the search toggle', () => {
    h.inbox = [];
    render(<Messages />, { wrapper: TestWrapper });

    const toggle = screen.getByTestId('inbox-messages-search-btn');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByPlaceholderText('Search messages')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.change(screen.getByPlaceholderText('Search messages'), { target: { value: 'hello' } });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByPlaceholderText('Search messages')).toBeNull();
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

  it('says which query matched nothing and counts the filtered list in the header', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });

    search('  no-such-message-xyz  ');

    expect(screen.getByRole('status')).toHaveTextContent('No messages match "no-such-message-xyz"');
    expect(summary()).toBe(`2 people \u00b7 0 of 2 messages`);
    expect(screen.queryByText('Hello there')).toBeNull();
  });

  it('counts a partial match as K of M and lists only the matches', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });

    search('hello');

    expect(summary()).toBe(`2 people \u00b7 1 of 2 messages`);
    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(screen.getByText('Hello there')).toBeTruthy();
    expect(screen.queryByText('Lunch?')).toBeNull();
  });

  it('treats a whitespace-only query as no search', () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });

    search('   ');

    expect(summary()).toBe(`2 people \u00b7 2 messages`);
    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(screen.getByText('Hello there')).toBeTruthy();
    expect(screen.getByText('Lunch?')).toBeTruthy();
  });

  it('restores the full list and refocuses the field when the search is cleared', async () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });
    search('no-such-message-xyz');

    fireEvent.click(screen.getByTestId('inbox-messages-clear-search-btn'));

    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(screen.getByText('Hello there')).toBeTruthy();
    expect(screen.getByText('Lunch?')).toBeTruthy();
    expect(summary()).toBe(`2 people \u00b7 2 messages`);
    const input = screen.getByPlaceholderText('Search messages');
    expect(input).toHaveValue('');
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('shows the hidden search field again when Clear search is used', async () => {
    h.inbox = twoMessages;
    render(<Messages />, { wrapper: TestWrapper });
    search('no-such-message-xyz');
    // The open field shows the same icon as a decorator; the header toggle comes first.
    fireEvent.click(screen.getAllByTestId('SearchRoundedIcon')[0].closest('button')!);
    expect(screen.queryByPlaceholderText('Search messages')).toBeNull();

    fireEvent.click(screen.getByTestId('inbox-messages-clear-search-btn'));

    const input = screen.getByPlaceholderText('Search messages');
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('matches the Notebook empty state for a one-message inbox', () => {
    h.inbox = [twoMessages[0]];
    render(<Messages />, { wrapper: TestWrapper });

    search('zzz');

    expect(summary()).toBe('1 person \u00b7 0 of 1 message');
    expect(screen.getByTestId('inbox-messages-clear-search-btn')).toHaveClass(
      'MuiButton-variantOutlined',
      'MuiButton-colorNeutral'
    );
    expect(screen.getByText(/No messages match/)).toHaveStyle({ overflowWrap: 'anywhere' });
  });

  it('leaves messages with no populated sender out of the header count', () => {
    h.inbox = [...twoMessages, senderless];
    render(<Messages />, { wrapper: TestWrapper });
    expect(summary()).toBe(`2 people \u00b7 2 messages`);

    search('o');
    expect(summary()).toBe(`2 people \u00b7 2 of 2 messages`);
  });

  it('shows the empty-inbox placeholder when only unlisted messages exist', () => {
    h.inbox = [senderless];
    render(<Messages />, { wrapper: TestWrapper });

    expect(screen.getByText('inbox.noMessages')).toBeTruthy();
    expect(screen.queryByTestId('inbox-messages-no-matches')).toBeNull();
    expect(summary()).toBe('0 people \u00b7 0 messages');
  });

  it('counts a SYSTEM alert as a message but not a person', () => {
    h.inbox = [{ id: 'a1', userId: 'SYSTEM', type: 'common', title: 'Alert', message: 'x' }];
    render(<Messages />, { wrapper: TestWrapper });

    expect(summary()).toBe('0 people \u00b7 1 message');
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
      expect(screen.queryByText('inbox.noMessages')).toBeNull();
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
    expect(summary()).toBe(`0 people \u00b7 0 messages`);
  });
});
