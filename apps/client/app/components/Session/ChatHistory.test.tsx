import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import type { IChatHistoryItem } from '@bike4mind/common';

/**
 * `chatCompletion={isStreamingItem ? chatCompletion : undefined}` is the only thing
 * that scopes live streaming state to one message. Everything downstream trusts it:
 * MessageContent renders the rapid-reply bubble behind a bare `{chatCompletion && ...}`
 * with no quest check of its own, so if this ternary ever handed the completion to
 * every item, the acknowledgement would appear on every message in the transcript.
 *
 * Virtuoso is replaced with a plain list so `itemContent` runs for every row without a
 * viewport, and MessageContent with a spy so the per-row props are inspectable.
 */

const messageContentSpy = vi.fn();

const mocks = vi.hoisted(() => ({
  flashMessageHighlight: vi.fn(),
  registerScrollToMessageHandler: vi.fn(() => vi.fn()),
  search: {} as { questId?: string },
}));

vi.mock('@client/app/components/Session/MessageContent', () => ({
  default: (props: Record<string, unknown>) => {
    messageContentSpy(props);
    return <div data-testid={`message-${props.messageData ? (props.messageData as IChatHistoryItem).id : 'none'}`} />;
  },
}));

vi.mock('react-virtuoso', () => ({
  Virtuoso: ({
    data,
    itemContent,
    firstItemIndex = 0,
    components,
    context,
  }: {
    data: IChatHistoryItem[];
    itemContent: (index: number, item: IChatHistoryItem) => React.ReactNode;
    firstItemIndex?: number;
    components?: {
      Scroller?: React.ComponentType<{ children?: React.ReactNode }>;
      Header?: React.ComponentType<{ context?: unknown }>;
    };
    context?: unknown;
  }) => {
    const Scroller = components?.Scroller ?? 'div';
    const Header = components?.Header;
    return (
      <Scroller>
        {Header && <Header context={context} />}
        {data.map((item, i) => (
          <div key={item.id ?? i}>{itemContent(i + firstItemIndex, item)}</div>
        ))}
      </Scroller>
    );
  },
}));

vi.mock('./FallbackModelBadge', () => ({ default: () => null }));
vi.mock('@client/app/utils/chatScroll', () => ({
  flashMessageHighlight: mocks.flashMessageHighlight,
  registerScrollToMessageHandler: mocks.registerScrollToMessageHandler,
}));
vi.mock('@client/app/utils/scrollbarStyles', () => ({ scrollbarStyles: {} }));

// Spread the real module: ChatHistory only needs useSearch, but its transitive imports may
// reach other router exports, and a mock that omits an imported export throws at import time.
vi.mock('@tanstack/react-router', async () => ({
  ...(await vi.importActual('@tanstack/react-router')),
  useSearch: () => mocks.search,
}));

import ChatHistory from './ChatHistory';

const quest = (id: string | undefined) =>
  ({ id, prompt: `prompt ${id}`, replies: [], status: 'done' }) as IChatHistoryItem;

const chatCompletion = {
  completed: false,
  stopped: false,
  statusMessage: 'Running...',
  rapidReply: { content: 'Give me a moment.', status: 'completed' },
} as never;

type ScrollSpy = { scrollToIndex: ReturnType<typeof vi.fn> };

const historyElement = (
  history: IChatHistoryItem[],
  activeStreamingQuestId: string | null,
  virtuosoRef: { current: ScrollSpy | null } = { current: null },
  firstItemIndex = 0
) => (
  <ChatHistory
    filteredChatHistory={history}
    sessionId="session-1"
    mode="chat"
    activeStreamingQuestId={activeStreamingQuestId}
    chatCompletion={chatCompletion}
    onDelete={vi.fn()}
    onPinToggle={vi.fn()}
    onSendMessage={vi.fn()}
    model="gpt-4o"
    canUseAdminTools={false}
    virtuosoRef={virtuosoRef as never}
    firstItemIndex={firstItemIndex}
    onStartReached={vi.fn()}
    onAtBottomStateChange={vi.fn()}
    scrollbarWidth={0}
  />
);

const renderHistory = (
  history: IChatHistoryItem[],
  activeStreamingQuestId: string | null,
  virtuosoRef?: { current: ScrollSpy | null }
) => render(historyElement(history, activeStreamingQuestId, virtuosoRef));

/** messageData.id -> whether that row received a chatCompletion. */
const completionByMessage = () =>
  Object.fromEntries(
    messageContentSpy.mock.calls.map(([props]) => [
      (props.messageData as IChatHistoryItem)?.id ?? 'no-id',
      props.chatCompletion !== undefined,
    ])
  );

describe('ChatHistory - transcript landmark', () => {
  it('exposes the scroller as a named region, not a live log', () => {
    const { getByRole, queryByRole } = renderHistory([quest('a')], null);

    expect(getByRole('region', { name: 'Conversation' })).toBeTruthy();
    expect(queryByRole('log')).toBeNull();
  });
});

// The phone's Temporary chat pill hangs over the transcript top (Notebook Header).
describe('ChatHistory - room for the Temporary chat pill', () => {
  // jsdom applies the sm @media rule at its 1024px width, so read the xs rule from the sheet instead.
  const rulesFor = (element: HTMLElement) => {
    const css = [...document.querySelectorAll('style')].map(tag => tag.textContent ?? '').join('');
    return [...element.classList]
      .flatMap(name => [...css.matchAll(new RegExp(`\\.${name}\\{([^}]*)\\}`, 'g'))].map(match => match[1]))
      .join(';');
  };

  it('starts a temporary chat 40px lower on a phone only, and leaves any other chat alone', async () => {
    const { findByTestId, rerender } = render(
      React.cloneElement(historyElement([quest('a')], null), { temporaryChat: true })
    );
    const header = await findByTestId('chat-history-header');
    expect(rulesFor(header)).toContain('padding-top:40px');
    expect(getComputedStyle(header).paddingTop).toMatch(/^0(px)?$/);

    rerender(historyElement([quest('a')], null));
    expect(rulesFor(await findByTestId('chat-history-header'))).not.toContain('padding-top:40px');
  });
});

describe('ChatHistory - streaming state is scoped to one message', () => {
  beforeEach(() => {
    messageContentSpy.mockClear();
    mocks.search = {};
  });

  it('hands the chat completion to the streaming message only', () => {
    renderHistory([quest('c'), quest('b'), quest('a')], 'b');

    expect(completionByMessage()).toEqual({ a: false, b: true, c: false });
  });

  it('hands it to no message when nothing is streaming', () => {
    renderHistory([quest('b'), quest('a')], null);

    expect(completionByMessage()).toEqual({ a: false, b: false });
  });

  it('never matches a message with no id', () => {
    renderHistory([quest(undefined), quest('a')], null);

    expect(completionByMessage()).toEqual({ 'no-id': false, a: false });
  });

  // Pins the `messageData.id != null` half of the guard. activeStreamingQuestId is
  // typed `string | null` and derived from `streamingMessageData?.id ?? null`, so an
  // undefined cannot arrive through the types - the cast is deliberate. Without the
  // guard, undefined === undefined would light up every id-less row at once.
  it('does not match an id-less message on an undefined streaming id', () => {
    renderHistory([quest(undefined), quest('a')], undefined as unknown as null);

    expect(completionByMessage()).toEqual({ 'no-id': false, a: false });
  });

  it('matches exactly one message even when the streaming id is absent from the list', () => {
    renderHistory([quest('b'), quest('a')], 'not-here');

    expect(completionByMessage()).toEqual({ a: false, b: false });
  });
});

/**
 * `?questId=` on a session URL is how a feedback deep link names one turn. The list is
 * virtualized, so the target usually has no DOM node and the scroll must go through Virtuoso's
 * index API - a DOM query would find nothing and fail silently. The turn may also live in a
 * history page that has not loaded yet, so the effect has to keep retrying until it lands.
 */
describe('ChatHistory - questId deep link', () => {
  beforeEach(() => {
    messageContentSpy.mockClear();
    mocks.flashMessageHighlight.mockClear();
    mocks.search = {};
  });

  it('scrolls to the linked turn by index and flashes it', () => {
    mocks.search = { questId: 'b' };
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };

    // Rendered newest-first, so reversedHistory is [a, b, c] and 'b' is index 1.
    renderHistory([quest('c'), quest('b'), quest('a')], null, virtuosoRef);

    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledWith({
      index: 1,
      align: 'center',
      // Competes with Virtuoso's mount jump to the newest message; a smooth scroll loses.
      behavior: 'auto',
    });
    expect(mocks.flashMessageHighlight).toHaveBeenCalledWith('b');
  });

  // The list is mounted with a large first index so older pages can be prepended; a scroll
  // target past the item count would land on the newest message instead.
  it('scrolls by position in the loaded history, whatever the first item index is', () => {
    mocks.search = { questId: 'b' };
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };

    render(historyElement([quest('c'), quest('b'), quest('a')], null, virtuosoRef, 100000));

    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  });

  it('does nothing when the URL names no turn', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };

    renderHistory([quest('b'), quest('a')], null, virtuosoRef);

    expect(virtuosoRef.current.scrollToIndex).not.toHaveBeenCalled();
    expect(mocks.flashMessageHighlight).not.toHaveBeenCalled();
  });

  // The latch must close on a successful scroll, not on the first attempt: a link into an older
  // turn arrives before the page holding it, and latching on arrival would drop the link for good.
  it('still scrolls once a later history page brings the linked turn in', () => {
    mocks.search = { questId: 'old' };
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };

    const { rerender } = renderHistory([quest('b'), quest('a')], null, virtuosoRef);
    expect(virtuosoRef.current.scrollToIndex).not.toHaveBeenCalled();

    rerender(historyElement([quest('b'), quest('a'), quest('old')], null, virtuosoRef));

    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
    expect(mocks.flashMessageHighlight).toHaveBeenCalledWith('old');
  });
});
