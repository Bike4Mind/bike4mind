import { useUser } from '@client/app/contexts/UserContext';
import {
  useAutoRenameSession,
  useCloneSession,
  useCopySessionAsMarkdown,
  useDeleteSession,
  useDownloadSession,
  useMoveSession,
  useExportSessionToExcel,
  useExportSessionToWord,
  useExportSessionToHtml,
  useSendSessionToDataLake,
  useSummarizeSession,
  useToggleFavoriteSession,
  useUpdateSessionTags,
} from '@client/app/hooks/data/sessions';
import type { Theme } from '@mui/joy/styles';
import { conversationRowSx } from '@client/app/components/layouts/Notebook/Sidenav/kit';
import { useJobStatus } from '@client/app/hooks/useJobStatus';
import { useStreamingState } from '@client/app/hooks/useStreamingState';
import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import { ISessionDocument, ISessionFavoriteItem, InviteType, type WorkspaceSurface } from '@bike4mind/common';
import { AUTO_TITLE_PENDING_WINDOW_MS, formatSessionTitle, getPendingTitleLabel } from '@client/app/utils/sessionTitle';
import CloseIcon from '@mui/icons-material/Close';
import DeleteOutline from '@mui/icons-material/DeleteOutline';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DownloadIcon from '@mui/icons-material/Download';
import EditIcon from '@mui/icons-material/Edit';
import GridOnIcon from '@mui/icons-material/GridOn';
import ArticleIcon from '@mui/icons-material/Article';
import HtmlIcon from '@mui/icons-material/Html';
import FavoriteIcon from '@mui/icons-material/Favorite';
import FavoriteBorderIcon from '@mui/icons-material/FavoriteBorder';
import FolderCopyIcon from '@mui/icons-material/FolderCopy';
import DriveFileMoveOutlinedIcon from '@mui/icons-material/DriveFileMoveOutlined';
import FileDownloadOutlinedIcon from '@mui/icons-material/FileDownloadOutlined';
import CompareArrowsIcon from '@mui/icons-material/CompareArrows';
import MagnifyingGlassIcon from '@mui/icons-material/ManageSearch';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import GearIcon from '@mui/icons-material/Settings';
import TagIcon from '@mui/icons-material/Style';
import SendIcon from '@mui/icons-material/Send';
import { DataLakeIcon, DATA_LAKE } from '@client/app/components/datalake/dataLakeBranding';
import {
  Badge,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Divider,
  Dropdown,
  IconButton,
  Menu,
  MenuButton,
  MenuItem,
  Tooltip,
  Typography,
} from '@mui/joy';
import { FC, ReactNode, memo, useRef, useState, useCallback, useMemo, useEffect } from 'react';

import SessionMetadataModal from '@client/app/components/common/SessionMetadataModal';
import ShareDocumentModal from '@client/app/components/common/ShareModal';
import SessionRenameInput from '@client/app/components/Session/RenameInput';
import { userCanDeleteDoc, userCanShareDoc, userCanUpdateDoc } from '@client/app/utils/userPermission';
import { useNavigate } from '@tanstack/react-router';
import { useSessions } from '@client/app/contexts/SessionsContext';
import ConfirmActionModal from '@client/app/components/ConfirmActionModal';
import { useProjectAddToModal } from '@client/app/components/Project/ProjectAddToModal';
import FolderPlusIcon from '@mui/icons-material/CreateNewFolder';
import { useTranslation } from 'react-i18next';
import AutoAwesomeOutlinedIcon from '@mui/icons-material/AutoAwesomeOutlined';
import useToggle from '@client/app/hooks/useToggle';
import NotebookCurationModal from '@client/app/components/ProfileModal/NotebookCurationModal';
import MenuBookIcon from '@mui/icons-material/MenuBook';
import { useTriggerProactiveMessages } from '@client/app/hooks/data/agentProactiveMessaging';
import { useSessionUnreadCount } from '@client/app/hooks/useUnreadProactiveMessages';
import { green, greenAlpha } from '@client/app/utils/themes/colors';
import { useWorkspaceTargets } from '@client/app/hooks/useWorkspaceTargets';
import WorkspaceTargetMenuItems from '@client/app/components/Session/WorkspaceTargetMenuItems';
import MenuSubmenu, { keepMenuOpenForSubmenu } from '@client/app/components/common/MenuSubmenu';
import MoveSessionConfirmModal from '@client/app/components/Session/MoveSessionConfirmModal';

const MENU_VIEWPORT_PADDING_PX = 8;

// Shared by the sidebar (right-start) and header (bottom-start) actions menus, which can
// be taller than the viewport. preventOverflow on both axes slides the menu back on screen
// (the vertical axis is the main axis for right-start, the alt axis for bottom-start);
// tether: false lets it cover its button, and MENU_SX scrolls whatever still doesn't fit.
const MENU_MODIFIERS = [
  {
    name: 'preventOverflow',
    options: { altAxis: true, tether: false, padding: MENU_VIEWPORT_PADDING_PX },
  },
];

const MENU_SX = {
  zIndex: 1400,
  borderRadius: '10px',
  maxHeight: `calc(100vh - ${2 * MENU_VIEWPORT_PADDING_PX}px)`,
  overflowY: 'auto',
} as const;

/**
 * Classify message count into two tiers:
 * 'light' = 0-10 messages (neutral/subtle)
 * 'substantial' = 10+ messages (green/highlighted)
 */
const getMessageCountTier = (count: number | undefined | null): 'light' | 'substantial' => {
  if (count === undefined || count === null || count <= 10) return 'light';
  return 'substantial';
};

const SessionSidenavItem: FC<{
  session: ISessionDocument;
  onClick?: () => void;
  location?: 'header';
  favoriteSessions?: ISessionFavoriteItem[];
  isEditMode?: boolean;
  isChecked?: boolean;
  onToggleSelection?: () => void;
  isShared?: boolean;
  showMessageCount?: boolean;
  /** Override the rendered name (e.g. /opti shows still-default-named sessions as
   *  "New conversation"). Falsy values fall back to the formatted session name. */
  displayNameOverride?: string;
  /** Explicit selected state. When provided, drives the row highlight instead of the default
   *  `currentSessionId === session.id` comparison. Surfaces that track their active notebook
   *  outside SessionsContext (e.g. /opti, whose docked session lives in the `?session=` URL,
   *  not `currentSessionId`) pass this so the highlight matches the open chat rather than a
   *  stale/foreign context value. Omit it to keep the default context-driven behavior. */
  selected?: boolean;
  /** Optional icon/badge rendered before the session name. Surface-scoped rails use it to
   *  mark rows that carry a surface-specific artifact; omitted rows render unchanged. */
  leadingDecorator?: ReactNode;
  /** Row only opens the session: no actions menu (rename, favorite, share, move, delete, export).
   *  Header mode falls back to the plain row, since its name button is the menu trigger. */
  readOnly?: boolean;
}> = ({
  session,
  onClick,
  location,
  favoriteSessions = [],
  isEditMode = false,
  isChecked = false,
  onToggleSelection,
  isShared = false,
  showMessageCount = true,
  displayNameOverride,
  selected,
  leadingDecorator,
  readOnly = false,
}): React.JSX.Element => {
  const { currentSessionId } = useSessions();
  const { currentUser, isAdmin } = useUser();
  const [openShareModal, setOpenShareModal] = useState(false);
  const [openSessionModal, setOpenSessionModal] = useState(false);
  const [openNotebookCurationModal, toggleNotebookCurationModal] = useToggle();
  const { openModal } = useProjectAddToModal();
  const cloneSession = useCloneSession();
  const moveSession = useMoveSession();
  const { current: currentWorkspace, copyTargets, moveTargets } = useWorkspaceTargets(session);
  const [pendingMove, setPendingMove] = useState<WorkspaceSurface | null>(null);
  // Controlled so a submenu (MenuSubmenu) can close the whole menu once one of its items is picked.
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const handleMenuOpenChange = useCallback((_event: unknown, isOpen: boolean) => setMenuOpen(isOpen), []);
  const copySessionAsMarkdown = useCopySessionAsMarkdown();
  const downloadSession = useDownloadSession();
  const exportToExcel = useExportSessionToExcel();
  const exportToWord = useExportSessionToWord();
  const exportToHtml = useExportSessionToHtml();
  const sendToDataLake = useSendSessionToDataLake();
  const { isFeatureEnabled } = useAdminSettingsCache();
  const summarizeSession = useSummarizeSession();
  const toggleFavoriteSession = useToggleFavoriteSession(session.id);
  const updateSessionTags = useUpdateSessionTags();
  const autoRename = useAutoRenameSession();
  const deleteSession = useDeleteSession();
  const triggerProactiveMessages = useTriggerProactiveMessages();
  const textRef = useRef<HTMLDivElement>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [isTextTruncated, setIsTextTruncated] = useState(false);
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [openDeleteModal, setOpenDeleteModal] = useState(false);
  const isFavorite = useMemo(
    () => favoriteSessions.some(favSession => favSession.id === session.id),
    [favoriteSessions, session.id]
  );

  // Get unread proactive message count for this session
  const unreadCount = useSessionUnreadCount(session.id);

  const { isJobRunning, getRunningJobs } = useJobStatus();
  const isProcessingJobs = isJobRunning(session.id);
  const runningJobTypes = getRunningJobs(session.id);

  // Existing sessions may have a raw JSON literal as their name. Format it for
  // display so the sidebar (and the derived accessible name) stays readable.
  // `now` is state so the row re-renders when the pending window closes; otherwise a session
  // whose auto-title never lands would show the placeholder until the row remounts.
  const [now, setNow] = useState(() => Date.now());
  // Auto-naming runs off the first prompt, so an empty notebook from New keeps its default name.
  // sawPrompt bridges the gap between the stream ending and the new title (or lastUsedModel) landing.
  const isPromptInFlight = useStreamingState(s => s.sessions.has(session.id));
  const [sawPrompt, setSawPrompt] = useState(false);
  if (isPromptInFlight && !sawPrompt) setSawPrompt(true);
  const hasPrompt = isPromptInFlight || sawPrompt || !!session.lastUsedModel || (session.messageCount ?? 0) > 0;
  const pendingTitleLabel = hasPrompt ? getPendingTitleLabel(session.name, session.firstCreated, now) : null;
  useEffect(() => {
    if (!pendingTitleLabel || !session.firstCreated) return;
    const closesIn = new Date(session.firstCreated).getTime() + AUTO_TITLE_PENDING_WINDOW_MS - Date.now();
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, closesIn));
    return () => clearTimeout(timer);
  }, [pendingTitleLabel, session.firstCreated]);
  const displayName = useMemo(
    () => displayNameOverride || pendingTitleLabel || formatSessionTitle(session.name),
    [displayNameOverride, pendingTitleLabel, session.name]
  );

  // The real underlying title - used to pre-fill the rename input so the user edits what's
  // actually stored, never the synthetic display override (e.g. /opti's "New conversation",
  // which would otherwise be persisted verbatim on a blind Enter). Matches displayName for
  // every caller that doesn't pass an override.
  const editableName = useMemo(() => formatSessionTitle(session.name), [session.name]);

  const canShare = useMemo(() => userCanShareDoc(currentUser, session), [currentUser, session]);
  const canUpdate = useMemo(() => userCanUpdateDoc(currentUser, session), [currentUser, session]);
  const canDelete = useMemo(() => userCanDeleteDoc(currentUser, session), [currentUser, session]);

  const isProcessing =
    downloadSession.isPending ||
    cloneSession.isPending ||
    moveSession.isPending ||
    summarizeSession.isPending ||
    updateSessionTags.isPending ||
    deleteSession.isPending ||
    isProcessingJobs; // Include background job status

  // An explicit `selected` prop wins over the context comparison so surfaces whose active
  // notebook isn't tracked in SessionsContext (e.g. /opti's docked `?session=`) can highlight
  // the row that's actually open. `?? ` (not `||`) means only an omitted prop falls through -
  // a deliberate `selected={false}` keeps the row unhighlighted rather than reviving the
  // stale context match.
  const isSelected = selected ?? currentSessionId === session.id;

  // Check if text is truncated to determine if tooltip should be shown
  useEffect(() => {
    const checkTextTruncation = () => {
      if (textRef.current) {
        const element = textRef.current;
        setIsTextTruncated(element.scrollWidth > element.clientWidth);
      }
    };

    checkTextTruncation();

    // Check on window resize as well
    window.addEventListener('resize', checkTextTruncation);
    return () => window.removeEventListener('resize', checkTextTruncation);
  }, [displayName]);

  const handleShareClick = useCallback(() => {
    setOpenShareModal(true);
  }, []);

  const handleOpenSessionModal = useCallback(() => {
    setOpenSessionModal(true);
  }, []);

  const handleCloneSession = useCallback(() => {
    cloneSession.mutate(session.id);
  }, [cloneSession, session.id]);

  // Picking the session's own workspace is a plain clone; any other names its destination.
  const handleCloneInto = useCallback(
    (target: WorkspaceSurface) => {
      cloneSession.mutate(
        target.id === currentWorkspace?.id ? session.id : { sessionId: session.id, targetSurface: target.id }
      );
    },
    [cloneSession, currentWorkspace, session.id]
  );

  const handleMoveConfirm = useCallback(async () => {
    if (!pendingMove) return;
    try {
      await moveSession.mutateAsync({ sessionId: session.id, targetSurface: pendingMove.id });
      // The open notebook just left the workspace being viewed: follow it to its new home.
      if (isSelected) navigate({ href: pendingMove.sessionHref(session.id) });
    } catch {
      // useMoveSession already reports the failure.
    }
    setPendingMove(null);
  }, [pendingMove, moveSession, session.id, isSelected, navigate]);

  const handleMoveCancel = useCallback(() => setPendingMove(null), []);

  const handleDownloadSession = useCallback(() => {
    downloadSession.mutate(session);
  }, [downloadSession, session]);

  const handleExportToExcel = useCallback(() => {
    exportToExcel.mutate(session);
  }, [exportToExcel, session]);

  const handleExportToWord = useCallback(() => {
    exportToWord.mutate(session);
  }, [exportToWord, session]);

  const handleExportToHtml = useCallback(() => {
    exportToHtml.mutate(session);
  }, [exportToHtml, session]);

  const handleCopyAsMarkdown = useCallback(() => {
    copySessionAsMarkdown.mutate(session);
  }, [copySessionAsMarkdown, session]);

  const handleSendToDataLake = useCallback(() => {
    sendToDataLake.mutate(session);
  }, [sendToDataLake, session]);

  const handleSummarizeSession = useCallback(() => {
    summarizeSession.mutate(session.id);
  }, [summarizeSession, session.id]);

  const handleToggleFavoriteSession = useCallback(async () => {
    try {
      await toggleFavoriteSession.mutateAsync();
    } catch (error) {
      console.error('Error toggling favorite:', error);
    }
  }, [toggleFavoriteSession]);

  const handleUpdateSessionTags = useCallback(() => {
    updateSessionTags.mutate(session.id);
  }, [updateSessionTags, session.id]);

  const handleAddProjectModalOpen = useCallback(() => {
    openModal(session.id, 'session');
  }, [openModal, session.id]);

  const handleOpenCurateModal = useCallback(() => {
    toggleNotebookCurationModal();
  }, [toggleNotebookCurationModal]);

  const handleTriggerProactiveMessages = useCallback(() => {
    triggerProactiveMessages.mutate(session.id);
  }, [triggerProactiveMessages, session.id]);

  const handleOpenDeleteModal = useCallback(() => {
    setOpenDeleteModal(true);
  }, []);

  const handleRename = useCallback(() => {
    setIsEditing(true);
  }, []);

  const handleRenameSuccess = useCallback(() => {
    setIsEditing(false);
  }, []);

  const handleDeleteSessionConfirm = useCallback(async () => {
    const { newLastNotebookId, deletedNotebookId } = await deleteSession.mutateAsync(session.id);
    if (!newLastNotebookId) {
      navigate({ to: '/new' });
    } else if (deletedNotebookId === currentSessionId) {
      navigate({ to: `/notebooks/${newLastNotebookId}` });
    }
    setOpenDeleteModal(false);
  }, [deleteSession, session.id, navigate, currentSessionId]);

  const handleDeleteSessionCancel = useCallback(() => {
    setOpenDeleteModal(false);
  }, []);

  const handleCloseSessionModal = useCallback(() => {
    setOpenSessionModal(false);
  }, []);

  // Rendered in both menu variants (header dropdown and row menu). With one place to clone to there
  // is nothing to choose, so Clone stays a plain item; Move to is a submenu even with one target.
  const workspaceMenuItems = (
    <>
      {copyTargets.length > 1 ? (
        <MenuSubmenu
          label="Clone to"
          icon={<FolderCopyIcon />}
          testId="session-menu-clone-into"
          onCloseMenu={closeMenu}
          disabled={cloneSession.isPending}
        >
          <WorkspaceTargetMenuItems
            targets={copyTargets}
            testIdPrefix="session-menu-clone-into"
            onSelect={handleCloneInto}
            disabled={cloneSession.isPending}
          />
        </MenuSubmenu>
      ) : (
        <MenuItem
          onClick={handleCloneSession}
          className="sidenav-item-menuitem-clone"
          data-testid="sidenav-item-menuitem-clone"
        >
          <FolderCopyIcon /> {t('notebooks.clone')}
        </MenuItem>
      )}
      {moveTargets.length > 0 && (
        <MenuSubmenu
          label="Move to"
          icon={<DriveFileMoveOutlinedIcon />}
          testId="session-menu-move-to"
          onCloseMenu={closeMenu}
          disabled={moveSession.isPending}
        >
          <WorkspaceTargetMenuItems
            targets={moveTargets}
            testIdPrefix="session-menu-move-to"
            onSelect={setPendingMove}
            disabled={moveSession.isPending}
          />
        </MenuSubmenu>
      )}
    </>
  );

  // Rendered in both menu variants, like workspaceMenuItems.
  const exportMenuItems = (
    <MenuSubmenu
      label="Export"
      icon={<FileDownloadOutlinedIcon />}
      testId="sidenav-item-menuitem-export"
      onCloseMenu={closeMenu}
    >
      <MenuItem
        onClick={handleExportToWord}
        className="sidenav-item-menuitem-export-word"
        data-testid="sidenav-item-menuitem-export-word"
        disabled={exportToWord.isPending}
      >
        <ArticleIcon /> Word (.docx)
      </MenuItem>
      <MenuItem
        onClick={handleExportToExcel}
        className="sidenav-item-menuitem-export-excel"
        data-testid="sidenav-item-menuitem-export-excel"
        disabled={exportToExcel.isPending}
      >
        <GridOnIcon /> Excel (.xlsx)
      </MenuItem>
      <MenuItem
        onClick={handleExportToHtml}
        className="sidenav-item-menuitem-export-html"
        data-testid="sidenav-item-menuitem-export-html"
        disabled={exportToHtml.isPending}
      >
        <HtmlIcon /> HTML (.html)
      </MenuItem>
      <MenuItem
        onClick={handleDownloadSession}
        className="sidenav-item-menuitem-download"
        data-testid="sidenav-item-menuitem-download"
      >
        <DownloadIcon /> Plain text (.txt)
      </MenuItem>
    </MenuSubmenu>
  );

  const ShareModal = useMemo(
    () =>
      openShareModal ? (
        <ShareDocumentModal
          onClose={() => setOpenShareModal(false)}
          open={openShareModal}
          id={session.id}
          name={formatSessionTitle(session.name)}
          type={InviteType.Session}
          users={session.users}
          ownerId={session.userId}
        />
      ) : null,
    [openShareModal, session.id, session.name, session.users, session.userId]
  );

  const boxStyles = useMemo(
    () => [
      // The header shows the open notebook's title, not a list selection: no wash, no bar.
      (theme: Theme) => conversationRowSx(theme, isSelected && location !== 'header'),
      {
        '&:hover': {
          '& .item-actions:not(.isProcessing)': {
            visibility: 'visible',
            opacity: 1,
          },
        },
        '& .item-actions:not(.isProcessing)': {
          visibility: isSelected ? 'visible' : 'hidden',
          opacity: isSelected ? 1 : 0,
        },
        // A touch screen has no hover to reveal the row menu, and a keyboard user tabbing onto it
        // would otherwise land on an invisible button.
        '@media (hover: none)': {
          '& .item-actions:not(.isProcessing)': { visibility: 'visible', opacity: 1 },
        },
        '&:focus-within .item-actions:not(.isProcessing)': { visibility: 'visible', opacity: 1 },
        // Header style
        ...(location === 'header' && {
          display: 'flex',
          '&:hover': {
            backgroundColor: 'transparent',
          },
        }),
      },
    ],
    [isSelected, location]
  );

  return (
    <>
      <Box
        position="relative"
        sx={boxStyles}
        // The open notebook's row, by id, so a tutorial can ring it however many favorites sit above it.
        data-current-notebook={isSelected && location !== 'header' ? 'true' : undefined}
      >
        {isEditing ? (
          <SessionRenameInput
            data-testid="sidenav-item-rename-input"
            session={session}
            initialValue={editableName}
            size="sm"
            sx={{ mx: '1em' }}
            id="sessionNameEdit"
            variant="plain"
            type="text"
            onSuccess={handleRenameSuccess}
          />
        ) : location === 'header' && !readOnly ? (
          /* Header mode: name, chip, and dropdown arrow all in one unified container */
          <Dropdown open={menuOpen} onOpenChange={handleMenuOpenChange}>
            <Badge
              color="danger"
              size="sm"
              invisible={unreadCount === 0}
              sx={{
                flex: 1,
                minWidth: 0,
                '& .MuiBadge-badge': {
                  right: 8,
                  top: 8,
                },
              }}
            >
              <Tooltip sx={{ zIndex: 10001 }} title={isTextTruncated ? displayName : ''} followCursor>
                <MenuButton
                  data-testid="sidenav-item-menu-btn"
                  slots={{ root: Button }}
                  variant="plain"
                  sx={{
                    justifyContent: 'flex-start',
                    padding: '0',
                    background: 'transparent',
                    minHeight: '32px',
                    '&:hover': {
                      background: 'transparent',
                    },
                    gap: '6px',
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  {leadingDecorator}
                  <Typography
                    ref={textRef}
                    level="body-xs"
                    sx={theme => ({
                      textAlign: 'left',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      color: theme.palette.neutral.softColor,
                      fontWeight: 500,
                      fontSize: '14px',
                      minWidth: 0,
                    })}
                  >
                    {displayName}
                  </Typography>
                  {showMessageCount && (
                    <Chip
                      size="sm"
                      variant="soft"
                      sx={theme => {
                        const base = theme.palette.background.surface2;
                        const isLight = getMessageCountTier(session.messageCount) === 'light';
                        const tint = isLight
                          ? theme.palette.fileBrowser.statusChip.backgroundColor
                          : theme.palette.mode === 'dark'
                            ? greenAlpha[800][20]
                            : greenAlpha[800][20];
                        return {
                          height: '20px',
                          fontSize: '12px',
                          fontWeight: 500,
                          flexShrink: 0,
                          minWidth: 'auto',
                          '& .MuiChip-label': { px: '2px' },
                          background: `linear-gradient(${tint}, ${tint}), linear-gradient(${base}, ${base})`,
                          color: isLight
                            ? theme.palette.fileBrowser.statusChip.textColor
                            : theme.palette.mode === 'dark'
                              ? theme.palette.text.primary
                              : green[800],
                          border: isLight
                            ? `1px solid ${theme.palette.fileBrowser.statusChip.borderColor}`
                            : `1px solid ${green[800]}`,
                        };
                      }}
                    >
                      {session.messageCount !== undefined && session.messageCount !== null ? session.messageCount : '?'}
                    </Chip>
                  )}
                  <KeyboardArrowDownIcon sx={{ fontSize: 16, flexShrink: 0, opacity: 0.6 }} />
                </MenuButton>
              </Tooltip>
            </Badge>
            <Menu
              className="menuSurface"
              onBlur={keepMenuOpenForSubmenu}
              sx={MENU_SX}
              variant={'outlined'}
              placement="bottom-start"
              direction="ltr"
              modifiers={MENU_MODIFIERS}
            >
              {canUpdate && (
                <MenuItem onClick={handleToggleFavoriteSession} className="sidenav-item-menuitem-favorite">
                  {isFavorite ? (
                    <>
                      <FavoriteIcon color="primary" /> {t('llm.unfavorite')}
                    </>
                  ) : (
                    <>
                      <FavoriteBorderIcon /> {t('llm.favorite')}
                    </>
                  )}
                </MenuItem>
              )}
              <MenuItem
                id="add-project"
                onClick={handleAddProjectModalOpen}
                className="sidenav-item-menuitem-addproject"
              >
                <FolderPlusIcon /> {t('projects.add_to_project')}
              </MenuItem>
              {canShare && (
                <MenuItem onClick={handleShareClick} className="sidenav-item-menuitem-share">
                  <CompareArrowsIcon /> {t('share')}
                </MenuItem>
              )}
              <Divider sx={{ my: 1 }} />
              {canUpdate && (
                <>
                  <MenuItem
                    onClick={handleRename}
                    className="sidenav-item-menuitem-rename"
                    data-testid="sidenav-item-menuitem-rename"
                  >
                    {isEditing ? <CloseIcon /> : <EditIcon />} {t('rename')}
                  </MenuItem>
                  <MenuItem onClick={() => autoRename.mutate(session.id)} className="sidenav-item-menuitem-autorename">
                    <AutoAwesomeOutlinedIcon /> {t('notebooks.auto_rename')}
                  </MenuItem>
                </>
              )}
              {workspaceMenuItems}
              <MenuItem onClick={handleCopyAsMarkdown} className="sidenav-item-menuitem-copy-markdown">
                <ContentCopyIcon /> Copy as Markdown
              </MenuItem>
              <Divider sx={{ my: 1 }} />
              {exportMenuItems}
              {isFeatureEnabled('EnableDataLakes') && (
                <MenuItem
                  onClick={handleSendToDataLake}
                  className="sidenav-item-menuitem-send-datalake"
                  data-testid="sidenav-item-menuitem-send-datalake"
                  disabled={sendToDataLake.isPending}
                >
                  <DataLakeIcon /> Send to {DATA_LAKE}
                </MenuItem>
              )}
              {canUpdate && (
                <>
                  <MenuItem onClick={handleSummarizeSession} className="sidenav-item-menuitem-summarize">
                    <GearIcon /> {t('notebooks.summarize')}
                  </MenuItem>
                  <MenuItem onClick={handleUpdateSessionTags} className="sidenav-item-menuitem-tags">
                    <TagIcon /> {t('sidenav.sessions.item.genTags')}
                  </MenuItem>
                  <MenuItem
                    onClick={handleOpenCurateModal}
                    className="sidenav-item-menuitem-curate"
                    data-testid="sidenav-item-menuitem-curate"
                  >
                    <MenuBookIcon /> Curate
                  </MenuItem>
                  {isAdmin && (
                    <MenuItem
                      onClick={handleTriggerProactiveMessages}
                      className="sidenav-item-menuitem-trigger-proactive"
                      data-testid="sidenav-item-menuitem-trigger-proactive"
                      disabled={triggerProactiveMessages.isPending}
                    >
                      <SendIcon /> Test Proactive Messages
                    </MenuItem>
                  )}
                </>
              )}
              <MenuItem
                onClick={handleOpenSessionModal}
                className="sidenav-item-menuitem-viewinfo"
                data-testid="sidenav-item-menuitem-viewinfo"
              >
                <MagnifyingGlassIcon /> {t('notebooks.view_info')}
              </MenuItem>
              <Divider sx={{ my: 1 }} />
              {canDelete && (
                <MenuItem
                  onClick={handleOpenDeleteModal}
                  color="danger"
                  className="sidenav-item-menuitem-delete"
                  data-testid="sidenav-item-menuitem-delete"
                >
                  <DeleteOutline />
                  {t('notebooks.delete')}
                </MenuItem>
              )}
            </Menu>
            {openSessionModal && <SessionMetadataModal session={session} onClose={handleCloseSessionModal} />}
            {ShareModal}
          </Dropdown>
        ) : (
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              width: '100%',
              gap: '12px',
            }}
          >
            {isEditMode && (
              <Checkbox
                data-testid="sidenav-item-checkbox"
                checked={isChecked}
                onChange={onToggleSelection}
                size="sm"
                sx={{
                  flexShrink: 0,
                  ml: '8px',
                }}
              />
            )}
            <Badge
              color="danger"
              size="sm"
              invisible={unreadCount === 0}
              sx={{
                flex: 1,
                minWidth: 0,
                '& .MuiBadge-badge': {
                  right: 8,
                  top: 8,
                },
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  width: '100%',
                  minWidth: 0,
                  pr: '36px',
                }}
              >
                <Tooltip sx={{ zIndex: 10001 }} title={isTextTruncated ? displayName : ''} followCursor>
                  <Button
                    data-testid="sidenav-item-session-btn"
                    sx={{
                      justifyContent: 'flex-start',
                      padding: isEditMode ? '0px' : '6px 12px',
                      paddingRight: isEditMode ? '0px' : '4px',
                      background: 'transparent',
                      minHeight: '36px',
                      '&:hover': {
                        background: 'transparent',
                      },
                      gap: '12px',
                      minWidth: 0,
                      maxWidth: '100%',
                      width: '100%',
                      flex: '1 1 auto',
                    }}
                    onClick={isEditMode ? onToggleSelection : onClick}
                    variant="plain"
                  >
                    {isShared && (
                      <Tooltip title="Shared with you" placement="top">
                        <Box
                          sx={theme => ({
                            width: '20px',
                            height: '20px',
                            borderRadius: '4px',
                            backgroundColor:
                              theme.palette.mode === 'dark' ? 'rgba(209, 228, 244, 0.1)' : 'rgba(209, 228, 244, 0.7)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                          })}
                        >
                          <CompareArrowsIcon
                            sx={theme => ({
                              fontSize: '14px',
                              color: theme.palette.mode === 'dark' ? '#D1E4F4' : '#335F70',
                            })}
                          />
                        </Box>
                      </Tooltip>
                    )}
                    {leadingDecorator}
                    <Typography
                      ref={textRef}
                      level="body-xs"
                      sx={theme => ({
                        textAlign: 'left',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        color: theme.palette.neutral.softColor,
                        fontWeight: 400,
                      })}
                    >
                      {displayName}
                    </Typography>
                  </Button>
                </Tooltip>
                {showMessageCount && (
                  <Chip
                    size="sm"
                    variant="soft"
                    sx={theme => {
                      const base = theme.palette.background.surface2;
                      const isLight = getMessageCountTier(session.messageCount) === 'light';
                      const tint = isLight
                        ? theme.palette.fileBrowser.statusChip.backgroundColor
                        : theme.palette.mode === 'dark'
                          ? greenAlpha[800][20]
                          : greenAlpha[800][20];
                      return {
                        height: '20px',
                        fontSize: '12px',
                        fontWeight: 500,
                        flexShrink: 0,
                        minWidth: 'auto',
                        '& .MuiChip-label': { px: '2px' },
                        background: `linear-gradient(${tint}, ${tint}), linear-gradient(${base}, ${base})`,
                        color: isLight
                          ? theme.palette.fileBrowser.statusChip.textColor
                          : theme.palette.mode === 'dark'
                            ? theme.palette.text.primary
                            : green[800],
                        border: isLight
                          ? `1px solid ${theme.palette.fileBrowser.statusChip.borderColor}`
                          : `1.5px solid ${green[800]}`,
                      };
                    }}
                  >
                    {session.messageCount !== undefined && session.messageCount !== null ? session.messageCount : '?'}
                  </Chip>
                )}
              </Box>
            </Badge>
          </Box>
        )}
        {/* Hide menu button in edit mode to focus on selection actions - sidenav only */}
        {!isEditMode && !readOnly && location !== 'header' && (
          <Box
            sx={{
              position: 'absolute',
              right: '0',
              top: '0',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '12px',
            }}
          >
            <Dropdown open={menuOpen} onOpenChange={handleMenuOpenChange}>
              <MenuButton
                data-testid="sidenav-item-menu-btn"
                aria-label="Chat options"
                size={'sm'}
                slots={{ root: IconButton }}
                className={isProcessing ? 'item-actions isProcessing' : 'item-actions'}
                sx={{
                  visibility: isProcessing ? 'visible' : 'hidden',
                  opacity: isProcessing ? 1 : 0,
                  transition: 'visibility 0s, opacity 0.5s ease',
                  '& .MuiSvgIcon-root': {
                    opacity: 0.5,
                    transition: 'opacity 0.3s ease',
                  },
                  '&:hover, &:focus, &:active': {
                    backgroundColor: 'transparent',
                    '& .MuiSvgIcon-root': {
                      opacity: 1,
                    },
                  },
                }}
              >
                {isProcessing ? (
                  <Tooltip
                    title={
                      runningJobTypes.length > 0
                        ? `Running: ${runningJobTypes.map(jobType => (jobType === 'generateTags' ? 'Tags' : 'Summary')).join(', ')}`
                        : 'Processing...'
                    }
                  >
                    <CircularProgress size="sm" />
                  </Tooltip>
                ) : (
                  <MoreVertIcon />
                )}
              </MenuButton>

              <Menu
                className="menuSurface"
                onBlur={keepMenuOpenForSubmenu}
                sx={MENU_SX}
                variant={'outlined'}
                placement="right-start"
                direction="ltr"
                modifiers={MENU_MODIFIERS}
              >
                {canUpdate && (
                  <MenuItem onClick={handleToggleFavoriteSession} className="sidenav-item-menuitem-favorite">
                    {isFavorite ? (
                      <>
                        <FavoriteIcon color="primary" /> {t('llm.unfavorite')}
                      </>
                    ) : (
                      <>
                        <FavoriteBorderIcon /> {t('llm.favorite')}
                      </>
                    )}
                  </MenuItem>
                )}
                <MenuItem
                  id="add-project"
                  onClick={handleAddProjectModalOpen}
                  className="sidenav-item-menuitem-addproject"
                >
                  <FolderPlusIcon /> {t('projects.add_to_project')}
                </MenuItem>
                {canShare && (
                  <MenuItem onClick={handleShareClick} className="sidenav-item-menuitem-share">
                    <CompareArrowsIcon /> {t('share')}
                  </MenuItem>
                )}
                <Divider sx={{ my: 1 }} />
                {canUpdate && (
                  <>
                    <MenuItem
                      onClick={handleRename}
                      className="sidenav-item-menuitem-rename"
                      data-testid="sidenav-item-menuitem-rename"
                    >
                      {isEditing ? <CloseIcon /> : <EditIcon />} {t('rename')}
                    </MenuItem>
                    <MenuItem
                      onClick={() => autoRename.mutate(session.id)}
                      className="sidenav-item-menuitem-autorename"
                    >
                      <AutoAwesomeOutlinedIcon /> {t('notebooks.auto_rename')}
                    </MenuItem>
                  </>
                )}
                {workspaceMenuItems}
                <MenuItem onClick={handleCopyAsMarkdown} className="sidenav-item-menuitem-copy-markdown">
                  <ContentCopyIcon /> Copy as Markdown
                </MenuItem>
                <Divider sx={{ my: 1 }} />
                {exportMenuItems}
                {isFeatureEnabled('EnableDataLakes') && (
                  <MenuItem
                    onClick={handleSendToDataLake}
                    className="sidenav-item-menuitem-send-datalake"
                    data-testid="sidenav-item-menuitem-send-datalake"
                    disabled={sendToDataLake.isPending}
                  >
                    <DataLakeIcon /> Send to {DATA_LAKE}
                  </MenuItem>
                )}
                {canUpdate && (
                  <>
                    <MenuItem onClick={handleSummarizeSession} className="sidenav-item-menuitem-summarize">
                      <GearIcon /> {t('notebooks.summarize')}
                    </MenuItem>
                    <MenuItem onClick={handleUpdateSessionTags} className="sidenav-item-menuitem-tags">
                      <TagIcon /> {t('sidenav.sessions.item.genTags')}
                    </MenuItem>
                    <MenuItem
                      onClick={handleOpenCurateModal}
                      className="sidenav-item-menuitem-curate"
                      data-testid="sidenav-item-menuitem-curate"
                    >
                      <MenuBookIcon /> Curate
                    </MenuItem>
                    {isAdmin && (
                      <MenuItem
                        onClick={handleTriggerProactiveMessages}
                        className="sidenav-item-menuitem-trigger-proactive"
                        data-testid="sidenav-item-menuitem-trigger-proactive"
                        disabled={triggerProactiveMessages.isPending}
                      >
                        <SendIcon /> Test Proactive Messages
                      </MenuItem>
                    )}
                  </>
                )}
                <MenuItem
                  onClick={handleOpenSessionModal}
                  className="sidenav-item-menuitem-viewinfo"
                  data-testid="sidenav-item-menuitem-viewinfo"
                >
                  <MagnifyingGlassIcon /> {t('notebooks.view_info')}
                </MenuItem>
                <Divider sx={{ my: 1 }} />
                {canDelete && (
                  <MenuItem
                    onClick={handleOpenDeleteModal}
                    color="danger"
                    className="sidenav-item-menuitem-delete"
                    data-testid="sidenav-item-menuitem-delete"
                  >
                    <DeleteOutline />
                    {t('notebooks.delete')}
                  </MenuItem>
                )}
              </Menu>
            </Dropdown>

            {openSessionModal && <SessionMetadataModal session={session} onClose={handleCloseSessionModal} />}
            {ShareModal}
          </Box>
        )}
      </Box>
      <ConfirmActionModal
        data-testid="confirm-delete-modal"
        open={openDeleteModal}
        title={t('notebooks.delete')}
        description={t('notebooks.delete_confirm', { name: displayName })}
        onGoForward={handleDeleteSessionConfirm}
        onGoBackward={handleDeleteSessionCancel}
        forwardButtonText="Delete"
        backwardButtonText="Cancel"
        loading={deleteSession.isPending}
      />
      <MoveSessionConfirmModal
        open={!!pendingMove}
        sessionName={displayName}
        from={currentWorkspace}
        to={pendingMove}
        loading={moveSession.isPending}
        onConfirm={handleMoveConfirm}
        onCancel={handleMoveCancel}
      />
      {openNotebookCurationModal && (
        <NotebookCurationModal
          open={openNotebookCurationModal}
          onClose={toggleNotebookCurationModal}
          preSelectedSessionIds={[session.id]}
        />
      )}
    </>
  );
};

// Memoized: rendered once per notebook in the sidebar list (potentially thousands of rows).
// Skips re-render when its props are referentially equal - see NotebookRow in CombinedNotebooks.
export default memo(SessionSidenavItem);
