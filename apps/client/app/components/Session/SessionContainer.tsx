'use client';

import { Box, Button, Modal, ModalDialog, Typography, Stack } from '@mui/joy';
import ReplyStatus from '@client/app/components/common/ReplyStatus';
import { FC, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import SessionBottom from './SessionBottom';
import SessionMiddle from './SessionMiddle';
import SessionTop from './SessionTop';
import TemporaryChatMarker from './TemporaryChatMarker';
import NotebookSplash from './NotebookSplash';
import useSessionLayout, { type DefaultLayoutType } from '@client/app/hooks/useSessionLayout';
import { useNotebookFilepond } from '@client/app/components/Session/NotebookFilepondProvider';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import KnowledgeViewer from '../Knowledge/KnowledgeViewer';
import FloatingChatWindow from './FloatingChatWindow';
import DockedChatPanel from './DockedChatPanel';
import { useGetProject } from '@client/app/hooks/data/projects';
import { useNotebookSearch } from '@client/app/contexts/NotebookSearchContext';
import ResizableSplitter from './ResizableSplitter';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { useSearch, useNavigate } from '@tanstack/react-router';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { isTemporarySession } from '@bike4mind/common';
import { useSubscribeToSession, useSubscribeToSessionQuests } from '@client/app/hooks/data/sessions';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { recordSessionActivity } from '@client/app/utils/sessionActivityCleanup';
import { useStreamingState } from '@client/app/hooks/useStreamingState';
import { useQueryClient } from '@tanstack/react-query';
import { useFileDropZone } from './hooks/useFileDropZone';
import { SessionExportActionsDisabledProvider, useSessionExportActionsDisabled } from './SessionExportActionsContext';
import { SessionReadOnlyProvider, useSessionReadOnly } from './SessionReadOnlyContext';
import { ViewOnlyComposer } from './ViewOnlyComposer';
import { useSessionViewOnly } from '@client/app/hooks/useSessionViewOnly';
import { applySessionCreated } from './hooks/applySessionCreated';
import { useSessionCacheMigration } from './hooks/useSessionCacheMigration';
import { ChatCompletionProvider } from '@client/app/contexts/ChatCompletionContext';

/**
 * Decide whether to (re)invoke `changeSession` for the routed session id.
 *
 * Returns true only for a not-yet-loading session that differs from the one in
 * context AND hasn't already been attempted this mount. The `attemptedSessionId`
 * check is the safety net: `changeSession` only advances `contextSessionId` on
 * success, so a failed open (404, network blip, 5xx) would otherwise re-fire on
 * every render - the original 404 retry-loop bug. Exported for unit testing.
 */
export function shouldAttemptSessionOpen(
  currentSessionId: string | undefined,
  contextSessionId: string | null,
  isLoading: boolean,
  attemptedSessionId: string | null
): currentSessionId is string {
  // Type guard: a true result implies `currentSessionId` is a non-empty string,
  // which lets callers use it without a redundant null-check.
  return (
    !isLoading && !!currentSessionId && currentSessionId !== contextSessionId && currentSessionId !== attemptedSessionId
  );
}

/**
 * The single predicate for the desktop side-by-side split (KnowledgeViewer beside the chat).
 * The chat's 56px app-chrome band, the ResizableSplitter, and the inter-pane padding all derive
 * from it - so a mobile split (collapsed to a stack) and every non-vertical layout get none of them.
 *
 * A positive `=== 'vertical'` check, deliberately: a NEW `DefaultLayoutType` member is false here by
 * default. This is exactly the property the old band predicate lacked - it was a `layout !== ...`
 * negative chain, so `horizontal`/`pip` silently fell into the true case (#2304). Exported and
 * table-tested so that regression cannot re-enter as the union grows.
 */
export function shouldShowChromeBand(layout: DefaultLayoutType, isMobile: boolean): boolean {
  return layout === 'vertical' && !isMobile;
}

/**
 * Main-axis direction of the row holding the KnowledgeViewer, the splitter and the chat.
 *
 * The 'row-reverse' case is load-bearing beyond layout. DOM order stays knowledge -> splitter
 * -> chat, which ResizableSplitter's children[0]/[2] lookup depends on, while the chat renders
 * physically LEFT and the viewer RIGHT. That is the whole reason ResizableSplitter SUBTRACTS
 * to move the separator right, in both its drag and its arrow keys. Turning this into a plain
 * 'row' moves the wrong pane and no test in that component would notice, so the coupling is
 * pinned in SessionContainer.openGuard.test.ts instead. Keep the two in sync.
 */
export function splitRowFlexDirection(layout: DefaultLayoutType, isMobile: boolean): 'row-reverse' | 'column' | 'row' {
  if (shouldShowChromeBand(layout, isMobile)) return 'row-reverse';
  if (layout === 'horizontal' || (isMobile && layout === 'vertical')) return 'column';
  return 'row';
}

interface SessionLayoutProps {
  listClosed?: boolean;
  height?: string;
  currentSessionId?: string;
  isLoading: boolean;
  /** When false, KnowledgeViewer won't auto-hide the layout when no artifacts exist. Useful for /opti where floatingChat layout is managed externally. */
  autoHideOnEmpty?: boolean;
  /** Custom splash to show instead of NotebookSplash when no session is active */
  customSplash?: React.ReactNode;
  /** Opt-in splash shown inside the chat area when the active session has no messages yet. Forwarded to SessionMiddle. */
  emptySessionSplash?: React.ReactNode;
  /** Extra action buttons rendered in the FloatingChatWindow header (before minimize/close) */
  floatingChatHeaderActions?: React.ReactNode;
  /** Overrides the docked/floating chat header's default "AI Chat" label (e.g. /opti swaps in the Data Lakes toggle). */
  dockedChatTitle?: React.ReactNode;
  /** Forwarded to FloatingChatWindow: its close button collapses to the pill instead of hiding the chat. */
  floatingChatCloseToPill?: boolean;
  /** Forwarded to FloatingChatWindow: offer the dock layouts. Off where the host clips a docked panel (e.g. /admin). */
  floatingChatDockable?: boolean;
  /** Called when the server auto-creates a session (e.g. first prompt with no session). Lets parent pages like /opti sync their local session state. */
  onSessionCreated?: (sessionId: string) => void;
  /** Show the conversation for reading only: no composer, no drop zone, no writing message actions. See SessionReadOnlyContext. */
  readOnly?: boolean;
  /** Hide the actions that move the conversation out of the chat (share, publish, fork, save as file). See SessionExportActionsContext. */
  disableExportActions?: boolean;
}

/**
 * Shown between the user hitting send on /new and the server confirming the session.
 * Mirrors the exact DOM structure of SessionMiddle so the visual transition is seamless:
 * session-middle-container -> session-middle-wrapper -> message-content-stack -> user-prompt + ReplyStatus
 */
const PendingFirstMessage: FC<{ message: string; isFullWidth?: boolean }> = ({ message, isFullWidth = false }) => (
  <Box
    className="session-middle-container"
    sx={{
      display: 'flex',
      flexDirection: 'column',
      overflowY: 'auto',
      height: '100%',
      scrollBehavior: 'smooth',
      width: '100%',
      flex: 1,
      minHeight: 0,
    }}
  >
    <Box
      className="session-middle-wrapper"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-start',
        width: '100%',
        flex: 'none',
        pt: 2,
        maxWidth: isFullWidth ? '100%' : '950px',
        marginX: 'auto',
        position: 'relative',
      }}
    >
      <Stack
        className="message-content-stack"
        sx={{ gap: 2, width: '100%', maxWidth: '100%', px: '20px', overflow: 'visible' }}
      >
        {/* User message — mirrors UserPrompt multi-section layout so bubble is content-width */}
        <Box sx={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 2 }}>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'flex-end', borderRadius: '8px' }}>
            <Box sx={{ maxWidth: '100%', alignSelf: 'end', borderRadius: '8px' }}>
              <Typography
                className="prompt-content"
                variant="soft"
                level="body-md"
                component="div"
                sx={theme => ({
                  margin: 0,
                  padding: 2,
                  backgroundColor: theme.palette.mode === 'light' ? '#F4F7F9' : 'background.panel',
                  borderRadius: '8px',
                  color: 'text.primary',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  overflowX: 'auto',
                })}
              >
                {message}
              </Typography>
            </Box>
          </Box>
        </Box>

        {/* AI thinking — matches StreamingMessage's ai-loading-status + ReplyStatus */}
        <Box
          data-testid="ai-loading-status"
          sx={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            width: '100%',
            justifyContent: 'center',
            mt: 2,
            mb: 1,
          }}
        >
          <ReplyStatus renderSpinnerStatusNull={false} status="Running..." />
        </Box>
      </Stack>
    </Box>
  </Box>
);

/** Full-container blur overlay shown while files are dragged over the chat. */
const DropFilesOverlay: FC = () => (
  <Box
    sx={{
      position: 'absolute',
      top: 0,
      left: 0,
      width: '100%',
      height: '100%',
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: theme => theme.palette.session.overlayBackground,
      backdropFilter: 'blur(10px)',
      // Cover the cache hint (1200) inside this chat; menus remain above (1500).
      zIndex: 1300,
      outline: '2px dashed',
      outlineColor: 'primary',
      outlineOffset: '-10px',
    }}
  >
    <Box sx={{ textAlign: 'center', display: 'flex', gap: '.5rem', zIndex: 110 }}>
      <CloudUploadIcon />
      <span>Drop files here to upload</span>
    </Box>
  </Box>
);

type SessionContainerBodyProps = Omit<SessionLayoutProps, 'readOnly' | 'disableExportActions'> & {
  showViewOnlyComposer: boolean;
};

const SessionContainerBody: FC<SessionContainerBodyProps> = ({
  showViewOnlyComposer,
  listClosed,
  currentSessionId,
  isLoading,
  autoHideOnEmpty,
  customSplash,
  emptySessionSplash,
  floatingChatHeaderActions,
  dockedChatTitle,
  floatingChatCloseToPill,
  floatingChatDockable,
  onSessionCreated,
}) => {
  const readOnly = useSessionReadOnly();
  const containerRef = useRef<HTMLDivElement>(null);
  const {
    changeSession,
    currentSessionId: contextSessionId,
    setCurrentSessionId,
    setCurrentSession,
    currentSession,
  } = useSessions();
  const queryClient = useQueryClient();
  const { migrateQuests, migrateSession, cleanupOptimistic } = useSessionCacheMigration();
  const pendingFirstMessage = useSessionLayout(s => s.pendingFirstMessage);
  const layout = useSessionLayout(s => s.layout);
  const knowledgeViewerWidth = useSessionLayout(s => s.knowledgeViewerWidth) || 50;
  const filepondRef = useNotebookFilepond();
  const {
    isDraggingOver,
    pastedFile,
    handleDragEnter,
    handleDragLeave,
    handleDragOver,
    handleDrop,
    handleConfirmUpload,
  } = useFileDropZone({ containerRef, filepondRef });
  const dropZoneHandlers = readOnly
    ? {}
    : { onDragEnter: handleDragEnter, onDragLeave: handleDragLeave, onDragOver: handleDragOver, onDrop: handleDrop };
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const knowledgeRef = useRef<HTMLDivElement>(null);
  const { projectId: searchProjectId } = useSearch({ strict: false }) as { projectId?: string };
  const { data: project } = useGetProject(searchProjectId as string);
  const { setShowPinnedOnly } = useNotebookSearch();
  const [isFullWidth, setIsFullWidth] = useState(false);
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const { subscribeToAction } = useWebsocket();

  // Stable ref for callback so the effect doesn't re-subscribe on every render
  const onSessionCreatedRef = useRef(onSessionCreated);
  useLayoutEffect(() => {
    onSessionCreatedRef.current = onSessionCreated;
  });

  // Track deferred project invalidation so we can clean up on unmount
  const projectInvalidationTimer = useRef<number | undefined>(undefined);

  // Keep a ref of the current projectId from router search params so the
  // session.created websocket callback always reads the latest value without
  // needing to be in its dependency array.
  const searchProjectIdRef = useRef(searchProjectId);
  useLayoutEffect(() => {
    searchProjectIdRef.current = searchProjectId;
  });

  useEffect(() => {
    const unsubscribe = subscribeToAction('session.created', async message => {
      if (message.action !== 'session.created') return;
      const { action, ...realSession } = message;

      const mintedHere = await applySessionCreated(realSession, {
        queryClient,
        migrateQuests,
        migrateSession,
        cleanupOptimistic,
        setCurrentSessionId,
        setCurrentSession,
        onSessionCreated: onSessionCreatedRef.current,
        navigateToSession: id => {
          const currentProjectId = searchProjectIdRef.current;
          return navigate({
            to: '/notebooks/$id',
            params: { id },
            search: currentProjectId ? { projectId: currentProjectId } : {},
            replace: true,
          });
        },
      });
      if (!mintedHere) return;

      // Defer project query invalidation so it doesn't trigger refetches/re-renders
      // during the critical streaming startup window
      const projectIdForInvalidation = searchProjectIdRef.current;
      if (projectIdForInvalidation) {
        clearTimeout(projectInvalidationTimer.current);
        projectInvalidationTimer.current = window.setTimeout(() => {
          queryClient.invalidateQueries({ queryKey: ['sessions', 'projects', projectIdForInvalidation] });
          queryClient.invalidateQueries({ queryKey: ['projects', projectIdForInvalidation] });
        }, 5000);
      }
    });

    return () => {
      unsubscribe();
      clearTimeout(projectInvalidationTimer.current);
    };
  }, [
    subscribeToAction,
    navigate,
    setCurrentSession,
    setCurrentSessionId,
    queryClient,
    migrateQuests,
    migrateSession,
    cleanupOptimistic,
  ]);

  // Measure SessionBottom height for dynamic positioning of scroll to bottom
  const sessionBottomRef = useRef<HTMLDivElement>(null);

  // Disable the collection subscription during active streaming to prevent dual-pipeline conflicts.
  const isStreaming = useStreamingState(s => (currentSessionId ? s.isStreamingSession(currentSessionId) : false));

  // Pass undefined while a new session is pending so subscription hooks don't fire
  // real API calls against the fake client-generated tmpId.
  const effectiveSessionId = pendingFirstMessage ? undefined : currentSessionId;
  useSubscribeToSessionQuests(effectiveSessionId, isStreaming);
  useSubscribeToSession(effectiveSessionId);

  // Memoized layout styles
  const layoutStyles = useMemo(() => {
    const isHorizontal = layout === 'horizontal';
    const isVertical = layout === 'vertical';
    const isPip = layout === 'pip';
    const isHide = layout === 'hide';
    const isNoAI = layout === 'noAI';
    const isFloatingChat = layout === 'floatingChat';
    const isDocked = layout === 'dockRight' || layout === 'dockBottom';

    // Force horizontal layout on mobile devices for better UX
    const effectiveIsHorizontal = isMobile && isVertical ? true : isHorizontal;
    const effectiveIsVertical = isMobile && isVertical ? false : isVertical;

    return {
      knowledge: isHide
        ? { visibility: 'hidden' as const, width: 0, height: 0, opacity: 0 }
        : isPip || isFloatingChat || isDocked
          ? { width: '100%', height: '100%' }
          : effectiveIsHorizontal
            ? { width: '100%', height: '50%' }
            : effectiveIsVertical
              ? { width: `${knowledgeViewerWidth}%`, height: '100%' }
              : { width: '100%', height: '100%' },

      chat: effectiveIsHorizontal
        ? { width: '100%', height: '50%' }
        : effectiveIsVertical
          ? { width: `${100 - knowledgeViewerWidth}%`, height: '100%' }
          : { width: '100%', height: '100%' },

      session: isNoAI
        ? { visibility: 'hidden' as const, display: 'none' as const, opacity: 0 }
        : isPip
          ? {
              position: 'fixed' as const,
              width: '40vw',
              height: '50vh',
              zIndex: 1200,
              bottom: '10px',
              right: '10px',
              border: '1px solid',
              borderColor: 'divider',
              borderRadius: '8px',
              backgroundColor: 'background.surface',
              overflow: 'hidden',
              boxShadow: (theme: any) => theme.palette.session.shadowLight,
            }
          : isFloatingChat || isDocked
            ? {
                // FloatingChat/Dock modes: chat is rendered inside FloatingChatWindow or DockedChatPanel
                display: 'none' as const,
              }
            : {},
    };
  }, [layout, knowledgeViewerWidth, isMobile]);

  // Track previous session ID to detect explicit "clear session" transitions
  const previousSessionIdRef = useRef(currentSessionId);

  // Track the last session ID we asked changeSession to open. changeSession only
  // updates contextSessionId on success, so when an open fails (e.g. the session
  // is inaccessible and the API 404s) the `currentSessionId !== contextSessionId`
  // guard below stays true. Without this ref, the effect would re-invoke
  // changeSession - and re-hit the failing API - on every subsequent render.
  const attemptedSessionIdRef = useRef<string | null>(null);

  // Change the session if the currentSessionId changes
  useEffect(() => {
    // Only call changeSession if it's different from context, and we haven't
    // already attempted to open this exact session (prevents a retry loop when
    // the open fails and contextSessionId never advances).
    if (shouldAttemptSessionOpen(currentSessionId, contextSessionId, isLoading, attemptedSessionIdRef.current)) {
      attemptedSessionIdRef.current = currentSessionId;
      void changeSession(currentSessionId);

      // Record activity when opening a session
      recordSessionActivity(currentSessionId);
    }

    // When parent explicitly clears the session (e.g., "New notebook" on /opti),
    // also clear the sessions context so SessionBottom doesn't send messages
    // to the stale previous session.
    if (!currentSessionId && previousSessionIdRef.current) {
      setCurrentSessionId(null);
      setCurrentSession(null);
      // Allow re-attempting any session next time one is selected, including the
      // one we just left (re-opening it should re-run the open flow).
      attemptedSessionIdRef.current = null;
    }

    previousSessionIdRef.current = currentSessionId;
  }, [currentSessionId, contextSessionId, changeSession, isLoading, setCurrentSessionId, setCurrentSession]);

  // Reset pin filter when session changes
  useEffect(() => {
    setShowPinnedOnly(false);
  }, [currentSessionId, setShowPinnedOnly]);

  // The side-by-side split (KnowledgeViewer beside the chat). Mobile collapses it to a
  // stack, so it is not one there.
  const isVerticalSplit = shouldShowChromeBand(layout, isMobile);
  // Only the edge FACING the splitter is padded here - the notebook layout already puts an
  // 8px gutter around the outside of the content, and paying it twice reads as a wide frame.
  // The row is reversed, so the chat sits left (inner edge = right) and the viewer right
  // (inner edge = left). Both panes carry their own 1px/8px frame already; this is only the
  // space between them.
  const chatPanePadding = isVerticalSplit ? { paddingRight: '8px' } : {};
  const knowledgePanePadding = isVerticalSplit ? { paddingLeft: '8px' } : {};

  const composer = !readOnly ? (
    <SessionBottom ref={sessionBottomRef} openingSessionId={currentSessionId} />
  ) : showViewOnlyComposer && currentSession ? (
    <ViewOnlyComposer ownerId={String(currentSession.userId)} />
  ) : null;

  return (
    <ChatCompletionProvider sessionId={currentSessionId ?? null}>
      <Box
        sx={{
          display: 'flex',
          flexDirection: splitRowFlexDirection(layout, isMobile),
          rowGap: layout === 'horizontal' || (isMobile && layout === 'vertical') ? '10px' : '0px',
          p: isMobile ? '0px' : '0px',
          height: '100%',
          width: '100%',
          position: layout === 'pip' ? 'static' : 'relative',
          gap: layout === 'horizontal' || (isMobile && layout === 'vertical') ? '10px' : '0px',
        }}
      >
        {layout !== 'hide' && layout !== 'dockRight' && layout !== 'dockBottom' && (
          <Box
            ref={knowledgeRef}
            sx={{ transition: 'all 0.3s ease', ...layoutStyles.knowledge, ...knowledgePanePadding }}
          >
            <KnowledgeViewer autoHideOnEmpty={autoHideOnEmpty} />
          </Box>
        )}
        {/* Resizable splitter - only show in vertical layout when KnowledgeViewer is visible (and not on mobile) */}
        {isVerticalSplit && <ResizableSplitter />}
        <Box
          ref={chatContainerRef}
          data-chat-overlay-root
          display="flex"
          sx={{
            transition: 'all 0.3s ease',
            visibility: 'visible',
            opacity: 1,
            ...(layout === 'pip' ? {} : layoutStyles.chat),
            ...layoutStyles.session,
            ...chatPanePadding,
            position: layout === 'pip' ? 'fixed' : 'relative',
          }}
        >
          <Box flexGrow={1} {...dropZoneHandlers}>
            {isDraggingOver && <DropFilesOverlay />}
            <Box
              sx={{
                width: '100%',
                height: '100%',
                border: layout === 'hide' || layout === 'pip' ? 'none' : '1px solid',
                // On phones the composer meets the screen's bottom edge, which the browser bar takes its color from.
                borderRadius: isMobile ? '8px 8px 0 0' : '8px',
                borderColor: 'divider',
                marginX: 'auto',
                position: 'relative',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden', // clips children to the frame's 8px radius
              }}
            >
              {/* SessionTop header. Skipped in floatingChat/dock like the chat content below:
                the parent Box is display:none there anyway, so this only kept dead controls
                (e.g. a second datalake-mode-toggle) mounted in the DOM. */}
              {layout !== 'floatingChat' && layout !== 'dockRight' && layout !== 'dockBottom' && (
                <Box
                  sx={theme => ({
                    // In flow, not absolute: it is the first row of the column, so it reserves
                    // its own height instead of needing a matching pt on the parent.
                    width: '100%',
                    flexShrink: 0,
                    // Only in the band: the full-width chat's bar is not a chrome header and
                    // a rule under it just cuts the pane in two.
                    borderBottom: isVerticalSplit ? '1px solid' : 'none',
                    borderColor: 'divider',
                    background: isVerticalSplit ? theme.palette.background.level1 : theme.palette.background.body,
                    zIndex: 1,
                    padding: '8px 8px 16px',
                    display: {
                      // xs (<600px) is always below useIsMobile's `sm` breakpoint, so isVerticalSplit
                      // is necessarily false here - the band never applies on a phone.
                      xs: project ? 'block' : 'none',
                      sm: isVerticalSplit ? 'flex' : 'block',
                    },
                    // Only the band is a fixed 56px (kept in sync with DockedChatPanel.tsx:54); outside it
                    // the bar is content-sized. Not framing the full-width chat is deliberate: the band's
                    // 16px gutter would shift SessionTop's leading DataLakeToggle (SessionTop.tsx:87).
                    ...(isVerticalSplit ? { height: '56px', alignItems: 'center', px: '16px', pb: '8px' } : {}),
                  })}
                >
                  <SessionTop listClosed={listClosed} onChatWidthToggle={setIsFullWidth} />
                </Box>
              )}
              {/* Outside the SessionTop wrapper: that wrapper is display:none below 600px. */}
              {layout !== 'floatingChat' && layout !== 'dockRight' && layout !== 'dockBottom' && (
                <TemporaryChatMarker />
              )}
              {/* Skip rendering chat content when floatingChat/dock is active — FloatingChatWindow
                or DockedChatPanel renders its own SessionMiddle + SessionBottom. Rendering duplicates
                here causes the hidden editor's SyncValuePlugin to call selectEnd() on every keystroke,
                which updates the global browser Selection API and steals focus from the visible editor. */}
              {layout !== 'floatingChat' && layout !== 'dockRight' && layout !== 'dockBottom' && (
                <>
                  {!currentSessionId ? (
                    customSplash || <NotebookSplash />
                  ) : (
                    <Box sx={{ position: 'relative', flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                      <SessionMiddle
                        isFullWidth={isFullWidth}
                        sessionId={currentSessionId}
                        emptySessionSplash={emptySessionSplash}
                      />
                      {pendingFirstMessage && (
                        <Box
                          sx={{
                            position: 'absolute',
                            inset: 0,
                            zIndex: 10,
                            display: 'flex',
                            flexDirection: 'column',
                            backgroundColor: 'background.body',
                          }}
                        >
                          <PendingFirstMessage message={pendingFirstMessage} />
                        </Box>
                      )}
                    </Box>
                  )}
                  {/* ActiveAgentExecutions used to live here as a fixed block
                    above SessionBottom, which created visual disconnect between
                    the user's prompt (rendered in the scrollable chat middle)
                    and the agent's live activity (parked at the bottom of the
                    viewport). It now renders inside ChatHistory's footer so
                    iteration streams and permission cards appear directly under
                    the last chat bubble and scroll with the rest of the
                    conversation. SessionBottom stays as the fixed input bar. */}
                  <Box
                    sx={{
                      flexShrink: 0,
                      width: '100%',
                      borderColor: 'divider',
                      backgroundColor: 'background.body',
                      zIndex: 10,
                    }}
                  >
                    {composer}
                  </Box>
                </>
              )}
            </Box>
          </Box>

          {!readOnly && !!pastedFile && (
            <Modal open onClose={() => handleConfirmUpload(false)}>
              <ModalDialog maxWidth="sm">
                <Typography component="h2">Confirm Upload</Typography>
                <Typography>Do you want to upload the file {pastedFile?.name}?</Typography>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1rem' }}>
                  <Button onClick={() => handleConfirmUpload(false)} color="neutral" variant="plain">
                    Cancel
                  </Button>
                  <Button onClick={() => handleConfirmUpload(true)} sx={{ marginLeft: '0.5rem' }}>
                    Upload
                  </Button>
                </div>
              </ModalDialog>
            </Modal>
          )}
        </Box>

        {/* Floating Chat Window - renders when layout is floatingChat */}
        {layout === 'floatingChat' && (
          <FloatingChatWindow
            headerActions={floatingChatHeaderActions}
            title={dockedChatTitle}
            closeToPill={floatingChatCloseToPill}
            dockable={floatingChatDockable}
          >
            <Box
              ref={containerRef}
              data-chat-overlay-root
              sx={{
                width: '100%',
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                backgroundColor: 'background.surface',
              }}
              {...dropZoneHandlers}
            >
              {isDraggingOver && <DropFilesOverlay />}
              {/* Chat content without SessionTop header for compact floating view.
                  pb mirrors the docked panel: keeps the last message's action row
                  off the input divider since the input has no top padding. */}
              {/* px aligns the message/status content with the input row (SessionBottom
                  pads 16px) so nothing hugs the narrow docked/floating panel edges. */}
              <TemporaryChatMarker />
              <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', px: '16px', pb: '24px' }}>
                {!currentSessionId ? (
                  customSplash || <NotebookSplash />
                ) : (
                  <Box
                    sx={{
                      position: 'relative',
                      flex: 1,
                      minHeight: 0,
                      // The scroll button extends into the status line below this pane.
                      overflow: 'visible',
                      display: 'flex',
                      flexDirection: 'column',
                    }}
                  >
                    <SessionMiddle
                      isFullWidth={false}
                      sessionId={currentSessionId}
                      emptySessionSplash={emptySessionSplash}
                    />
                    {pendingFirstMessage && (
                      <Box
                        sx={{
                          position: 'absolute',
                          inset: 0,
                          zIndex: 10,
                          display: 'flex',
                          flexDirection: 'column',
                          backgroundColor: 'background.body',
                        }}
                      >
                        <PendingFirstMessage message={pendingFirstMessage} />
                      </Box>
                    )}
                  </Box>
                )}
              </Box>
              {/* Input area */}
              <Box
                sx={{
                  flexShrink: 0,
                  width: '100%',
                  // The line sits on the composer box (SessionBottom), under the status line.
                  backgroundColor: 'background.body',
                }}
              >
                {composer}
              </Box>
            </Box>
          </FloatingChatWindow>
        )}

        {/* Docked Chat Panel - renders when layout is dockRight or dockBottom */}
        {(layout === 'dockRight' || layout === 'dockBottom') && (
          <DockedChatPanel headerActions={floatingChatHeaderActions} title={dockedChatTitle}>
            <Box
              ref={containerRef}
              data-chat-overlay-root
              sx={{
                width: '100%',
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                backgroundColor: 'background.surface',
              }}
              {...dropZoneHandlers}
            >
              {isDraggingOver && <DropFilesOverlay />}
              {/* px aligns the message/status content with the input row (SessionBottom
                  pads 16px) so nothing hugs the narrow docked/floating panel edges. minHeight,
                  not overflow hidden: the scroll-to-bottom button (SessionMiddle) hangs below
                  this pane into the status line and must stay visible. */}
              <TemporaryChatMarker />
              <Box
                sx={{
                  flex: 1,
                  minHeight: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  pl: '16px',
                  // Narrower on the right: the message list's own scrollbar already sits there.
                  pr: '8px',
                }}
              >
                {!currentSessionId ? (
                  customSplash || <NotebookSplash />
                ) : (
                  <SessionMiddle
                    isFullWidth={false}
                    sessionId={currentSessionId}
                    emptySessionSplash={emptySessionSplash}
                  />
                )}
              </Box>
              <Box
                sx={{
                  flexShrink: 0,
                  width: '100%',
                  // The line sits on the composer box (SessionBottom), under the status line.
                  backgroundColor: 'background.body',
                }}
              >
                {composer}
              </Box>
            </Box>
          </DockedChatPanel>
        )}
      </Box>
    </ChatCompletionProvider>
  );
};

// An enclosing SessionReadOnlyProvider also counts, so a host can set read-only once for a whole subtree.
// A notebook shared to the viewer without edit is read-only too; a host that set read-only itself
// shows its own notice, so the view-only composer appears only when that is the sole reason.
const SessionContainer: FC<SessionLayoutProps> = ({ readOnly = false, disableExportActions = false, ...props }) => {
  const inheritedReadOnly = useSessionReadOnly();
  const inheritedExportActionsDisabled = useSessionExportActionsDisabled();
  const viewOnly = useSessionViewOnly(props.currentSessionId);
  const hostReadOnly = inheritedReadOnly || readOnly;
  // The server refuses these for a temporary chat too; hiding them keeps the user from hitting that.
  const temporary = isTemporarySession(useSessions().currentSession);
  return (
    <SessionReadOnlyProvider readOnly={hostReadOnly || viewOnly}>
      <SessionExportActionsDisabledProvider
        disabled={inheritedExportActionsDisabled || disableExportActions || temporary}
      >
        <SessionContainerBody {...props} showViewOnlyComposer={viewOnly && !hostReadOnly} />
      </SessionExportActionsDisabledProvider>
    </SessionReadOnlyProvider>
  );
};

export default SessionContainer;
