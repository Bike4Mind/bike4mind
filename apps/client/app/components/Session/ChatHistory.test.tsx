import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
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
  totalListHeightChanged: undefined as ((height: number) => void) | undefined,
  initialTopMostItemIndex: undefined as unknown,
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
    totalListHeightChanged,
    initialTopMostItemIndex,
    onWheel,
    onTouchStart,
    onPointerDown,
    onKeyDown,
  }: {
    data: IChatHistoryItem[];
    itemContent: (index: number, item: IChatHistoryItem) => React.ReactNode;
    firstItemIndex?: number;
    components?: {
      Scroller?: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
      Header?: React.ComponentType<{ context?: unknown }>;
    };
    context?: unknown;
    totalListHeightChanged?: (height: number) => void;
    initialTopMostItemIndex?: unknown;
  } & Pick<React.HTMLAttributes<HTMLDivElement>, 'onWheel' | 'onTouchStart' | 'onPointerDown' | 'onKeyDown'>) => {
    const Scroller = components?.Scroller ?? 'div';
    const Header = components?.Header;
    mocks.totalListHeightChanged = totalListHeightChanged;
    mocks.initialTopMostItemIndex = initialTopMostItemIndex;
    // Like the real Virtuoso, root HTML props land on the Scroller element.
    return (
      <Scroller onWheel={onWheel} onTouchStart={onTouchStart} onPointerDown={onPointerDown} onKeyDown={onKeyDown}>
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
  firstItemIndex = 0,
  sessionId = 'session-1'
) => (
  <ChatHistory
    filteredChatHistory={history}
    sessionId={sessionId}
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

/**
 * A scrollToIndex fired before Virtuoso's first layout loses to its initialTopMostItemIndex jump,
 * so a link to a loaded turn must be the mount location itself. jsdom does no layout: these pin
 * the location Virtuoso is mounted with, not the pixels it scrolls to.
 */
describe('ChatHistory - mount location for a questId deep link', () => {
  // The bug's shape: five turns, the third with a 50-line list, the link naming the oldest.
  const longList = Array.from({ length: 50 }, (_, i) => `- item ${i + 1}`).join('\n');
  const fiveTurns = () => [
    quest('t5'),
    quest('t4'),
    { ...quest('t3'), prompt: longList } as IChatHistoryItem,
    quest('t2'),
    quest('t1'),
  ];

  beforeEach(() => {
    mocks.flashMessageHighlight.mockClear();
    mocks.initialTopMostItemIndex = undefined;
    mocks.search = {};
  });

  it('mounts the list centred on the linked turn and flashes it', () => {
    mocks.search = { questId: 't1' };

    renderHistory(fiveTurns(), null, { current: { scrollToIndex: vi.fn() } });

    // Newest-first in, oldest-first in the list: 't1' is index 0.
    expect(mocks.initialTopMostItemIndex).toEqual({ index: 0, align: 'center' });
    expect(mocks.flashMessageHighlight).toHaveBeenCalledWith('t1');
  });

  it('mounts on the newest message when the URL names no turn', () => {
    renderHistory(fiveTurns(), null, { current: { scrollToIndex: vi.fn() } });

    expect(mocks.initialTopMostItemIndex).toEqual({ index: 4, align: 'end' });
    expect(mocks.flashMessageHighlight).not.toHaveBeenCalled();
  });

  it('mounts on the newest message when the linked turn is not loaded yet', () => {
    mocks.search = { questId: 'older' };

    renderHistory(fiveTurns(), null, { current: { scrollToIndex: vi.fn() } });

    expect(mocks.initialTopMostItemIndex).toEqual({ index: 4, align: 'end' });
  });

  // Virtuoso ignores the prop after mount; a value that moved with the history would claim a
  // location the list never went to. The later page is the deep-link effect's job.
  it('keeps the mount location when a later page brings the linked turn in', () => {
    mocks.search = { questId: 'older' };
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };

    const { rerender } = renderHistory(fiveTurns(), null, virtuosoRef);
    rerender(historyElement([...fiveTurns(), quest('older')], null, virtuosoRef));

    expect(mocks.initialTopMostItemIndex).toEqual({ index: 4, align: 'end' });
    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
  });

  it('works the location out again when the history empties and the list mounts again', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };

    const { rerender } = renderHistory(fiveTurns(), null, virtuosoRef);
    rerender(historyElement([], null, virtuosoRef));
    mocks.search = { questId: 't2' };
    rerender(historyElement(fiveTurns(), null, virtuosoRef));

    expect(mocks.initialTopMostItemIndex).toEqual({ index: 1, align: 'center' });
  });
});

/**
 * Virtuoso's initialTopMostItemIndex jumps to the newest message using the heights it has at
 * mount. The last turns then grow (thumbnails, markdown, diagrams render late), which left an
 * opened notebook 50 to 460 px short of the bottom. While the notebook settles, every growth of
 * the list scrolls back to the newest message, until the reader takes over or the window ends.
 */
describe('ChatHistory - opens at the newest message', () => {
  // Real heights from the bug: a 919 px list whose last reply (a flowchart) grew it by 460 px.
  const MOUNT_HEIGHT = 919;
  const SETTLED_HEIGHT = MOUNT_HEIGHT + 460;
  const PIN = { index: 'LAST', align: 'end', behavior: 'auto' };
  const pinCalls = (spy: ScrollSpy) => spy.scrollToIndex.mock.calls.filter(([arg]) => arg.index === 'LAST');
  const growList = (height = SETTLED_HEIGHT) => act(() => mocks.totalListHeightChanged?.(height));
  let now = 1_000_000;
  let dateNow: { mockRestore: () => void };

  beforeEach(() => {
    mocks.search = {};
    mocks.registerScrollToMessageHandler.mockClear();
    now = 1_000_000;
    dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    dateNow.mockRestore();
  });

  it('scrolls back to the newest message, past the footer, each time the list grows while it settles', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    renderHistory([quest('c'), quest('b'), quest('a')], null, virtuosoRef);

    growList(MOUNT_HEIGHT);
    now += 1500;
    growList(SETTLED_HEIGHT);

    expect(pinCalls(virtuosoRef.current)).toHaveLength(2);
    expect(virtuosoRef.current.scrollToIndex).toHaveBeenLastCalledWith(PIN);
  });

  it('lets go once the settle window ends, so later growth is left to followOutput', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    renderHistory([quest('b'), quest('a')], null, virtuosoRef);

    now += 7900;
    growList();
    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);

    now += 200;
    growList(SETTLED_HEIGHT + 300);
    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);
  });

  it.each([
    ['a wheel scroll', (el: HTMLElement) => fireEvent.wheel(el, { deltaY: -120 })],
    ['a touch', (el: HTMLElement) => fireEvent.touchStart(el)],
    ['a scrollbar drag', (el: HTMLElement) => fireEvent.pointerDown(el)],
    ['a scroll key', (el: HTMLElement) => fireEvent.keyDown(el, { key: 'PageUp' })],
  ])('stops re-pinning after %s from the reader', (_label, userScroll) => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    renderHistory([quest('b'), quest('a')], null, virtuosoRef);

    growList(MOUNT_HEIGHT);
    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);

    userScroll(screen.getByRole('region', { name: 'Conversation' }));
    growList(SETTLED_HEIGHT);

    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);
  });

  it('stops re-pinning once something scrolls the list to a named turn', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    renderHistory([quest('c'), quest('b'), quest('a')], null, virtuosoRef);

    growList(MOUNT_HEIGHT);
    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);

    const scrollToMessage = mocks.registerScrollToMessageHandler.mock.calls.at(-1)?.[0] as unknown as (
      id: string
    ) => boolean;
    act(() => {
      scrollToMessage('b');
    });
    growList(SETTLED_HEIGHT);

    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);
    expect(virtuosoRef.current.scrollToIndex).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: 1, align: 'center' })
    );
  });

  it('never pins over a questId deep link, even before the linked turn has loaded', () => {
    // Control: the same notebook without a link pins on growth.
    const plainRef = { current: { scrollToIndex: vi.fn() } };
    const plain = renderHistory([quest('b'), quest('a')], null, plainRef);
    growList();
    expect(pinCalls(plainRef.current)).toHaveLength(1);
    plain.unmount();

    mocks.search = { questId: 'old' };
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    const { rerender } = renderHistory([quest('b'), quest('a')], null, virtuosoRef);
    growList(MOUNT_HEIGHT);

    rerender(historyElement([quest('b'), quest('a'), quest('old')], null, virtuosoRef));
    growList(SETTLED_HEIGHT);

    expect(pinCalls(virtuosoRef.current)).toHaveLength(0);
    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(virtuosoRef.current.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
  });

  it('starts a new settle window when another notebook opens', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    const { rerender } = render(historyElement([quest('b'), quest('a')], null, virtuosoRef));

    now += 9000;
    growList();
    expect(pinCalls(virtuosoRef.current)).toHaveLength(0);

    rerender(historyElement([quest('y'), quest('x')], null, virtuosoRef, 0, 'session-2'));
    growList();

    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);
  });

  it('starts the window when the history arrives, not when the empty notebook mounts', () => {
    const virtuosoRef = { current: { scrollToIndex: vi.fn() } };
    const { rerender } = render(historyElement([], null, virtuosoRef));

    now += 9000;
    rerender(historyElement([quest('b'), quest('a')], null, virtuosoRef));
    growList();

    expect(pinCalls(virtuosoRef.current)).toHaveLength(1);
  });
});

// Virtuoso sizes each row from the element itemContent returns, and a margin that escapes it is
// not counted, so opening a 4-turn notebook used to stop 3 x 48 px short of the newest reply.
// jsdom does no layout, so this reads the styles that decide what the measured box holds.
describe('ChatHistory - the gap between messages is inside the measured row', () => {
  const GAP = '48px';
  // filteredChatHistory is newest first; the list renders t1 (data index 0) down to t4.
  const fourTurns = [quest('t4'), quest('t3'), quest('t2'), quest('t1')];
  const anchorOf = (id: string) => screen.getByTestId(`message-${id}`).closest('[data-message-id]') as HTMLElement;
  const rowOf = (id: string) => anchorOf(id).parentElement as HTMLElement;

  it('pads every message after the first by 48px on the row itemContent returns', () => {
    render(historyElement(fourTurns, null));

    expect(getComputedStyle(rowOf('t1')).paddingTop).toMatch(/^0(px)?$|^$/);
    for (const id of ['t2', 't3', 't4']) {
      expect(getComputedStyle(rowOf(id)).paddingTop).toBe(GAP);
      expect(getComputedStyle(rowOf(id)).marginTop).toMatch(/^0(px)?$|^$/);
    }
  });

  it('keeps the gap off the scroll-to-message anchor, so its highlight covers only the message', () => {
    render(historyElement(fourTurns, null));

    for (const id of ['t1', 't2', 't3', 't4']) {
      expect(anchorOf(id).dataset.messageId).toBe(id);
      expect(getComputedStyle(anchorOf(id)).paddingTop).toMatch(/^0(px)?$|^$/);
    }
  });

  it('leaves the first loaded message unpadded whatever the first item index is', () => {
    render(historyElement(fourTurns, null, { current: null }, 1000));

    expect(getComputedStyle(rowOf('t1')).paddingTop).toMatch(/^0(px)?$|^$/);
    expect(getComputedStyle(rowOf('t2')).paddingTop).toBe(GAP);
  });
});
