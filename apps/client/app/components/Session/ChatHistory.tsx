import { IChatHistoryItem } from '@bike4mind/common';
import Box from '@mui/joy/Box';
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type FlatIndexLocationWithAlign, type VirtuosoHandle } from 'react-virtuoso';
import MessageContent from '@client/app/components/Session/MessageContent';
import FallbackModelBadge from './FallbackModelBadge';
import { SendMessageOptions } from '@client/app/utils/llm';
import { useSubscribeChatCompletion } from '@client/app/hooks/useSubscribeChatCompletion';
import { flashMessageHighlight, registerScrollToMessageHandler } from '@client/app/utils/chatScroll';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { useSearch } from '@tanstack/react-router';

// --- Virtuoso context type ---
// Passed via Virtuoso's `context` prop to stable module-level custom components.
// This avoids inline closures in `components` which would cause remounting.
type VirtuosoContext = {
  sessionId: string;
  footer: React.ReactNode;
  clearPhoneTemporaryPill: boolean;
};

// --- Stable module-level custom components for Virtuoso ---
// CRITICAL: These must NOT be defined inline in the `components` prop.
// Inline definitions create new component references on every render,
// causing React to unmount/remount the scroll container (losing scroll position).

const VirtuosoScroller = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  function VirtuosoScroller(props, ref) {
    return (
      <Box
        {...props}
        ref={ref}
        // The pane a Research Mode grid may widen to (usePaneLayout in ResearchModeResponseDisplay).
        data-chat-pane=""
        // A named region, not a live log: ReplyAnnouncer reads each reply once it completes.
        role="region"
        aria-label="Conversation"
        // Match the sidebar's scrollbar exactly (thin, same thumb/track).
        sx={scrollbarStyles}
      />
    );
  }
);

// On a phone the Temporary chat pill hangs over the top of the transcript (Notebook Header): 40px is
// the pill's 32px and 8px under it, so the first turn starts clear of it. xs matches that header.
const VirtuosoHeader: React.FC<{ context?: VirtuosoContext }> = ({ context }) => (
  <Box
    data-testid="chat-history-header"
    sx={{
      display: 'flex',
      justifyContent: 'center',
      mb: 1,
      pt: context?.clearPhoneTemporaryPill ? { xs: '40px', sm: 0 } : 0,
    }}
  >
    <FallbackModelBadge sessionId={context?.sessionId ?? ''} />
  </Box>
);
VirtuosoHeader.displayName = 'VirtuosoHeader';

const VirtuosoFooter: React.FC<{ context?: VirtuosoContext }> = ({ context }) => <>{context?.footer}</>;
VirtuosoFooter.displayName = 'VirtuosoFooter';

// Stable components object - same references across renders
const VIRTUOSO_COMPONENTS = {
  Header: VirtuosoHeader,
  Footer: VirtuosoFooter,
  Scroller: VirtuosoScroller,
};

// --- ChatHistory ---

// How long an opened notebook keeps re-pinning to its newest message (ms). The last turns grow
// after Virtuoso's mount jump as attachment thumbnails, markdown and diagrams render; on a slow
// open that runs for several seconds. Any scroll intent from the reader lets go sooner.
const OPEN_SETTLE_MS = 8000;

interface ChatHistoryProps {
  filteredChatHistory: IChatHistoryItem[];
  sessionId: string;
  mode: string;
  activeStreamingQuestId: string | null;
  chatCompletion: ReturnType<typeof useSubscribeChatCompletion>['chatCompletion'];
  onDelete: (messageData: IChatHistoryItem) => void;
  onPinToggle: (messageData: IChatHistoryItem) => void;
  onSendMessage: (messageData: Partial<IChatHistoryItem>, options: SendMessageOptions) => Promise<void>;
  model: string;
  canUseAdminTools: boolean;
  virtuosoRef: React.RefObject<VirtuosoHandle | null>;
  firstItemIndex: number;
  onStartReached: () => void;
  onAtBottomStateChange: (atBottom: boolean) => void;
  scrollbarWidth: number;
  /** Max width for chat content. The Virtuoso scroller spans full width (scrollbar at
   *  window edge) while content is centered within this constraint. */
  contentMaxWidth?: string;
  /** A user's temporary chat: on a phone, leave room at the top for its pill. */
  temporaryChat?: boolean;
  /** Callback to capture Virtuoso's scroller DOM element for native scroll operations
   *  (auto-scroll during streaming, scroll-to-bottom button). */
  scrollerRef?: (ref: HTMLElement | Window | null) => void;
  /** Content rendered at the bottom of the virtual list (streaming status, spinners).
   *  Lives inside Virtuoso's scroll container so it doesn't overlap the message list. */
  footer?: React.ReactNode;
}

const ChatHistory: React.FC<ChatHistoryProps> = memo(
  ({
    filteredChatHistory,
    sessionId,
    mode,
    activeStreamingQuestId,
    chatCompletion,
    onDelete,
    onPinToggle,
    onSendMessage,
    model,
    canUseAdminTools,
    virtuosoRef,
    firstItemIndex,
    onStartReached,
    onAtBottomStateChange,
    scrollbarWidth,
    contentMaxWidth,
    temporaryChat = false,
    scrollerRef,
    footer,
  }) => {
    // Reverse so oldest is at index 0, newest at last - Virtuoso renders top-to-bottom
    const reversedHistory = useMemo(() => [...filteredChatHistory].reverse(), [filteredChatHistory]);

    // NOTE: Virtuoso re-calls itemContent for ALL visible items on each streaming
    // chunk (because `data` reference changes). Non-streaming items get the same messageData
    // reference so React skips their DOM updates, but the component functions still execute.
    // If streaming becomes choppy with many visible messages, consider wrapping MessageContent
    // in React.memo to bail out early for unchanged props.
    const itemContent = useCallback(
      (virtualIndex: number, messageData: IChatHistoryItem) => {
        // Virtuoso's index is a virtual index offset by firstItemIndex.
        // Convert to the actual array position for correct isLastMessage / divider logic.
        const dataIndex = virtualIndex - firstItemIndex;
        const isStreamingItem = messageData.id != null && messageData.id === activeStreamingQuestId;
        const content = (
          <MessageContent
            sessionId={sessionId}
            messageData={messageData}
            mode={mode}
            index={dataIndex}
            onDelete={onDelete}
            onPinToggle={onPinToggle}
            onSendMessage={onSendMessage}
            isLastMessage={dataIndex === reversedHistory.length - 1}
            model={model}
            totalMessages={reversedHistory.length}
            chatCompletion={isStreamingItem ? chatCompletion : undefined}
            canUseAdminTools={canUseAdminTools}
          />
        );
        // The gap between messages is padding on the row Virtuoso measures: a margin escapes the
        // row, so the scroll to the newest message lands short of it by every gap above.
        // data-message-id is the anchor for scroll-to-message highlighting (see utils/chatScroll.ts);
        // it sits inside the padding so the highlight flash covers the message, not the gap.
        return (
          <Box sx={dataIndex !== 0 ? { pt: 6 } : undefined}>
            <Box
              data-message-id={messageData.id ?? undefined}
              sx={contentMaxWidth ? { maxWidth: contentMaxWidth, marginX: 'auto' } : undefined}
            >
              {content}
            </Box>
          </Box>
        );
      },
      [
        sessionId,
        mode,
        onDelete,
        onPinToggle,
        onSendMessage,
        model,
        canUseAdminTools,
        reversedHistory.length,
        firstItemIndex,
        activeStreamingQuestId,
        chatCompletion,
        contentMaxWidth,
      ]
    );

    const virtuosoContext = useMemo<VirtuosoContext>(
      () => ({ sessionId, footer, clearPhoneTemporaryPill: temporaryChat }),
      [sessionId, footer, temporaryChat]
    );

    // While set (epoch ms), a change in the list's height scrolls it back to the newest message.
    // Armed when a notebook opens; cleared by a scroll to a named turn or any reader scroll intent.
    const pinToNewestUntilRef = useRef(0);
    const hasHistory = reversedHistory.length > 0;

    useLayoutEffect(() => {
      pinToNewestUntilRef.current = hasHistory ? Date.now() + OPEN_SETTLE_MS : 0;
    }, [sessionId, hasHistory]);

    const releasePinToNewest = useCallback(() => {
      pinToNewestUntilRef.current = 0;
    }, []);

    // Virtuoso's index API reaches messages that are currently virtualized out and have no DOM
    // node, so neither caller below can use a DOM query. Returns false when the turn is not in
    // the loaded history at all.
    const scrollToMessage = useCallback(
      (messageId: string, behavior: 'smooth' | 'auto') => {
        const reversedIndex = reversedHistory.findIndex(item => item.id === messageId);
        if (reversedIndex === -1) return false;
        // scrollToIndex counts from the first loaded item, unlike the indexes itemContent receives.
        pinToNewestUntilRef.current = 0;
        virtuosoRef.current?.scrollToIndex({
          index: reversedIndex,
          align: 'center',
          behavior,
        });
        flashMessageHighlight(messageId);
        return true;
      },
      [reversedHistory, virtuosoRef]
    );

    // Scroll-to-message service for components rendered outside the chat tree.
    useEffect(() => {
      return registerScrollToMessageHandler(messageId => scrollToMessage(messageId, 'smooth'));
    }, [scrollToMessage]);

    // A feedback deep link (/notebooks/<sessionId>?questId=<questId>) names one turn. The turn is
    // virtualized out on arrival, and the history it lives in may not have loaded yet, so this
    // retries as `reversedHistory` grows and fires once the turn is actually present. A turn whose
    // page is never loaded is never scrolled to - the reader stays at the newest message, which is
    // where they would have landed without the link anyway.
    //
    // A scrollToIndex fired before Virtuoso's first layout loses to its initialTopMostItemIndex
    // jump, so a turn already loaded at mount is also the mount location below; there this effect
    // repeats the same index and its job is the flash. `auto`, not `smooth`: an animated scroll
    // started around mount can still be cut short by that jump.
    const scrolledToDeepLinkRef = useRef<string | null>(null);
    const { questId: deepLinkedQuestId } = useSearch({ strict: false }) as { questId?: string };

    useEffect(() => {
      if (!deepLinkedQuestId || scrolledToDeepLinkRef.current === deepLinkedQuestId) return;
      // Only latch once it actually scrolled, so a later history page can still satisfy the link.
      if (scrollToMessage(deepLinkedQuestId, 'auto')) {
        scrolledToDeepLinkRef.current = deepLinkedQuestId;
      }
    }, [deepLinkedQuestId, scrollToMessage]);

    // Virtuoso reads initialTopMostItemIndex only when it mounts, so the location is kept from the
    // render that mounts it and dropped when the history empties (Virtuoso unmounts below).
    const deepLinkedIndex = deepLinkedQuestId ? reversedHistory.findIndex(item => item.id === deepLinkedQuestId) : -1;
    const openingLocation: FlatIndexLocationWithAlign =
      deepLinkedIndex === -1
        ? { index: reversedHistory.length - 1, align: 'end' }
        : { index: deepLinkedIndex, align: 'center' };
    const [mountLocation, setMountLocation] = useState<FlatIndexLocationWithAlign | null>(null);
    if (hasHistory ? !mountLocation : mountLocation) {
      setMountLocation(hasHistory ? openingLocation : null);
    }

    // initialTopMostItemIndex lands on the newest message only for the heights measured at mount.
    // A deep link is left alone even before its turn loads: pinning would pull the reader off it.
    const handleTotalListHeightChanged = useCallback(() => {
      if (deepLinkedQuestId || Date.now() > pinToNewestUntilRef.current) return;
      // The last index also scrolls past the Footer, so this is the true bottom.
      virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' });
    }, [deepLinkedQuestId, virtuosoRef]);

    // Don't mount Virtuoso until data is available - initialTopMostItemIndex
    // only applies on mount, so the component must mount AFTER data loads
    // to start at the newest message or the linked turn. Render the footer fallback
    // so loading spinners and streaming messages still show.
    if (reversedHistory.length === 0) {
      return <>{footer}</>;
    }

    return (
      <Virtuoso
        ref={virtuosoRef}
        data={reversedHistory}
        computeItemKey={(virtualIndex: number, item: IChatHistoryItem) => item.id ?? String(virtualIndex)}
        firstItemIndex={firstItemIndex}
        initialTopMostItemIndex={mountLocation ?? openingLocation}
        followOutput="auto"
        atBottomThreshold={50}
        startReached={onStartReached}
        atBottomStateChange={onAtBottomStateChange}
        totalListHeightChanged={handleTotalListHeightChanged}
        // Spread onto the Scroller: wheel, touch, a scrollbar drag or a key in the list is the
        // reader taking over, so the open-time pin lets go.
        onWheel={releasePinToNewest}
        onTouchStart={releasePinToNewest}
        onPointerDown={releasePinToNewest}
        onKeyDown={releasePinToNewest}
        itemContent={itemContent}
        context={virtuosoContext}
        // Generous overscan: chat items are few and wildly uneven (a one-line reply next to a
        // multi-thousand-pixel artifact), so every mount/unmount changes how much of the list
        // is measured rather than estimated, and the total size - and the scroll position -
        // moves under the reader. Keeping items mounted across a screen's worth of scrolling
        // is what stops that churn.
        increaseViewportBy={{ top: 1500, bottom: 1500 }}
        components={VIRTUOSO_COMPONENTS}
        scrollerRef={scrollerRef}
        style={
          {
            flex: 1,
            minHeight: 0,
            '--chat-scrollbar-width': `${scrollbarWidth}px`,
          } as React.CSSProperties
        }
      />
    );
  }
);

ChatHistory.displayName = 'ChatHistory';

export default ChatHistory;
