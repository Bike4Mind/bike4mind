/*
Renders knowledge items by type: files (PDF, markdown, DOCX, CSV/JSON, text, code)
and AI-reply artifacts (Mermaid, Recharts, React/HTML/SVG, chess, lattice, Python). Each type
has a dedicated viewer; a retired in-chat QuestMaster plan tab shows the legacy plan note.
*/

import HighlightedCode from '@client/app/components/common/HighlightedCode';
import React, { useEffect, useLayoutEffect, useMemo, useState, useCallback, useRef, useSyncExternalStore } from 'react';
import { downloadData } from '@client/app/utils/download';
import { isOptimisticId } from '@client/app/utils/llm';
import { inlineBlessedScripts } from '@client/app/utils/inlineBlessedScripts';
import {
  useSessions,
  useWorkBenchFiles,
  useWorkBenchStore,
  useSystemPromptFiles,
} from '@client/app/contexts/SessionsContext';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useLLM } from '@client/app/contexts/LLMContext';
import {
  Box,
  Button,
  Stack,
  Typography,
  Tabs,
  Tooltip,
  CircularProgress,
  TabPanel,
  IconButton,
  ButtonGroup,
  Grid,
  AspectRatio,
  Select,
  Option,
} from '@mui/joy';
import dynamic from 'next/dynamic';
import { IFabFileDocument, isMediaOnlyMimeType, ISessionDocument } from '@bike4mind/common';
import MediaPlayer from '@client/app/components/Media/MediaPlayer';
import GenerationDetails from '@client/app/components/Media/GenerationDetails';
import TextViewer from './TextViewer';
import MarkdownViewer, { UnmarkedCitedPassage } from './MarkdownViewer';
import { citedPassageForFile } from './citedPassage';
import DocxViewer from './DOCXViewer';
import CSVViewer from './CSVViewer';
import LegacyQuestMasterNote from '../GenAI/LegacyQuestMasterNote';
import type { ArtifactType } from '@bike4mind/common';
import PictureInPictureIcon from '@mui/icons-material/PictureInPicture';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import CloseIcon from '@mui/icons-material/Close';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import FileDownloadOutlinedIcon from '@mui/icons-material/FileDownloadOutlined';
import CheckIcon from '@mui/icons-material/Check';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import SendIcon from '@mui/icons-material/Send';
import ExpandMore from '@mui/icons-material/ExpandMore';
import ExtensionOff from '@mui/icons-material/ExtensionOff';
import Splitscreen from '@mui/icons-material/Splitscreen';
import FormatListNumbered from '@mui/icons-material/FormatListNumbered';
import MenuBookIcon from '@mui/icons-material/MenuBook';
import { create } from 'zustand';
import {
  setSessionLayout,
  clearRecentArtifacts,
  clearSessionScopedViewerState,
  replacePendingFileText,
  saveOpenArtifactContent,
} from '@client/app/hooks/useSessionLayout';
import useSessionLayout from '@client/app/hooks/useSessionLayout';
import { ArtifactData, CodeArtifactData } from '@client/app/hooks/useSessionLayout';
import { SupportedFabFileMimeTypes } from '@bike4mind/common';
import EditFileDialog, { EditOptions } from './EditFileDialog';
import DiffPreview from './DiffPreview';
import { Theme } from '@mui/joy/styles';
import MermaidChart from '../Charts/MermaidChart';
import RechartsRenderer from '../Charts/RechartsRenderer';
import {
  type MermaidArtifact,
  type ReactArtifact,
  type HtmlArtifact,
  type SvgArtifact,
  type RechartsArtifact,
  type ChessArtifact,
  type LatticeArtifact,
  type PythonArtifact,
} from '@bike4mind/common';
import ChessBoard from '../Chess/ChessBoard';
import InteractiveChessBoard from '../Chess/InteractiveChessBoard';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { isListingOnly } from '@client/app/utils/listingOnlyFile';
import { useFileUrlWhenReady } from '@client/app/hooks/useFileUrlWhenReady';
import { useApplySavedFabFile } from '@client/app/hooks/useApplySavedFabFile';
import { readFabFileText } from '@client/app/utils/readFabFileText';
import { StreamedChatCompletionAction, type IMessageDataToClient } from '@bike4mind/common';
import { z } from 'zod';
import XLSXViewer from './XLSXViewer';
import { toast } from 'sonner';
import DownloadMenu, { downloadFile, copyToClipboard } from '../common/DownloadMenu';
import { openInNewTab } from '@client/app/utils/externalLinks';
import ShareIcon from '@mui/icons-material/Share';
import { useUser } from '@client/app/contexts/UserContext';
import { usePublishShare } from '@client/app/hooks/usePublishShare';
import { useTeamOrg } from '@client/app/hooks/useTeamOrg';
import { buildArtifactPublishWiring } from '@client/app/utils/publishApi';
import { brand } from '@client/app/utils/themes/colors';
import JSONViewer from './JSONViewer';
import { api } from '@client/app/contexts/ApiContext';
import { findArtifactSaveTarget } from '@client/app/utils/artifactPersistence';
import { useRefreshArtifactOnNewVersion } from '@client/app/hooks/useRefreshArtifactOnNewVersion';
import { useOpenArtifactFollowsReplies } from '@client/app/hooks/useOpenArtifactFollowsReplies';
import { useQueryClient } from '@tanstack/react-query';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { useArtifact } from '@client/app/hooks/data/artifacts';
import { useArtifactPersistence } from '@client/app/hooks/useArtifactPersistence';
import ContentPreviewModal from '@client/app/components/ProfileModal/ContentPreviewModal';
import { useAdminTools } from '@client/app/hooks/useAdminTools';
import { useMessageFiles } from '@client/app/hooks/useMessageFiles';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import ErrorBoundary from '@client/app/components/common/ErrorBoundary';
import { extractMermaidFence } from '@client/app/utils/mermaidFence';
import { serverStorageLimitMessage } from '@client/app/utils/storageQuota';
import { getInsufficientCreditsMessage } from '@client/app/utils/error';
import type { ReactArtifactGroupRole } from '@client/app/utils/reactArtifactGroup';
import { reactPublishFiles } from '@client/app/utils/reactArtifactPublish';
import { ArtifactSharePrompt } from '@client/app/components/explore/ArtifactSharePrompt';
import { useSessionExportActionsDisabled } from '@client/app/components/Session/SessionExportActionsContext';

// Dynamic imports for artifact viewers
const ReactArtifactViewer = dynamic(() => import('./ReactArtifactViewer'), {
  ssr: false,
  loading: () => (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
      <CircularProgress />
    </Box>
  ),
});

const HtmlArtifactViewer = dynamic(() => import('./HtmlArtifactViewer'), {
  ssr: false,
  loading: () => (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
      <CircularProgress />
    </Box>
  ),
});

const SvgArtifactViewer = dynamic(() => import('./SvgArtifactViewer'), {
  ssr: false,
  loading: () => (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
      <CircularProgress />
    </Box>
  ),
});

const LatticeViewer = dynamic(() => import('./LatticeViewer'), {
  ssr: false,
  loading: () => (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
      <CircularProgress />
    </Box>
  ),
});

const PythonArtifactViewer = dynamic(() => import('./PythonArtifactViewer'), {
  ssr: false,
  loading: () => (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
      <CircularProgress />
    </Box>
  ),
});

// Helper function to get language for syntax highlighting
const getLanguageFromFileName = (fileName: string): string => {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  const languageMap: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    py: 'python',
    java: 'java',
    cpp: 'cpp',
    cs: 'csharp',
    php: 'php',
    rb: 'ruby',
    go: 'go',
    swift: 'swift',
    kt: 'kotlin',
    rs: 'rust',
    css: 'css',
    less: 'less',
    sass: 'sass',
    scss: 'scss',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    sh: 'bash',
    bash: 'bash',
    json: 'json',
    md: 'markdown',
    html: 'html',
    xml: 'xml',
  };
  return languageMap[ext] || 'typescript'; // Default to typescript if extension not found
};

const PdfViewer = dynamic(() => import('@client/app/components/PdfViewer'), {
  ssr: false,
  loading: () => (
    <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
      <CircularProgress />
    </Box>
  ),
});

interface IBaseKnowledgeItem {
  id: string;
  title: string;
  timestamp?: number; // For ordering items
}

interface IFileKnowledgeItem extends IBaseKnowledgeItem {
  type: 'file';
  content: IFabFileDocument;
}
/** A retired in-chat QuestMaster plan; `content` is the legacy plan id and is never fetched. */
interface IQuestMasterKnowledgeItem extends IBaseKnowledgeItem {
  type: 'questmaster';
  content: string;
}
interface ICodeKnowledgeItem extends IBaseKnowledgeItem {
  type: 'code';
  content: CodeArtifactData;
}
interface IMermaidKnowledgeItem extends IBaseKnowledgeItem {
  type: 'mermaid';
  content: MermaidArtifact;
}

interface IRechartsKnowledgeItem extends IBaseKnowledgeItem {
  type: 'recharts';
  content: RechartsArtifact;
}

interface IChessKnowledgeItem extends IBaseKnowledgeItem {
  type: 'chess';
  content: ChessArtifact;
}

interface IReactKnowledgeItem extends IBaseKnowledgeItem {
  type: 'react';
  content: ReactArtifact;
  reactGroup?: ReactArtifactGroupRole;
}

interface IHtmlKnowledgeItem extends IBaseKnowledgeItem {
  type: 'html';
  content: HtmlArtifact;
}

interface ISvgKnowledgeItem extends IBaseKnowledgeItem {
  type: 'svg';
  content: SvgArtifact;
}

interface ILatticeKnowledgeItem extends IBaseKnowledgeItem {
  type: 'lattice';
  content: LatticeArtifact;
}

interface IPythonKnowledgeItem extends IBaseKnowledgeItem {
  type: 'python';
  content: PythonArtifact;
}

type KnowledgeItem =
  | IFileKnowledgeItem
  | IQuestMasterKnowledgeItem
  | ICodeKnowledgeItem
  | IMermaidKnowledgeItem
  | IRechartsKnowledgeItem
  | IChessKnowledgeItem
  | IReactKnowledgeItem
  | IHtmlKnowledgeItem
  | ISvgKnowledgeItem
  | ILatticeKnowledgeItem
  | IPythonKnowledgeItem;

interface EditPreviewState {
  result: { original: string; modified: string; diff: React.ComponentProps<typeof DiffPreview>['diff'] };
  item: IFileKnowledgeItem;
}

interface KnowledgeViewerState {
  selectedTabIndex: number;
  showLineNumbers: boolean;
}

const useKnowledgeViewer = create<KnowledgeViewerState>(() => ({
  selectedTabIndex: 0,
  showLineNumbers: false,
}));

export const setKnowledgeViewer = useKnowledgeViewer.setState;

/**
 * Decides whether the KnowledgeViewer should overwrite the content it is currently showing
 * with the copy fetched from the DB.
 *
 * The content shown when the viewer opens is the freshly-iterated/streamed version, which
 * reaches memory (via the chat preview card and the one-shot write on open) BEFORE the async
 * on-quest-completion persist finishes. During that window a DB read returns the PREVIOUS
 * version. Blindly applying it is the #457 regression - the just-opened version flickers back
 * to the stale one. The opened content carries no version of its own, so we cannot compare
 * versions directly; instead we compare the DB version against a `baselineVersion` captured
 * when the current content was pinned (the DB version present at open time):
 *
 *  - If the DB content already equals what we show, there is nothing to do.
 *  - Otherwise adopt the DB copy ONLY when it is a strictly NEWER version than the baseline
 *    (a genuine new persisted version), never a same-or-older-version stale read.
 *
 * Missing versions coerce to 0. Extracted as a pure predicate so the guard can be unit tested
 * without mounting KnowledgeViewer.
 */
export const shouldSyncArtifactFromDb = (params: {
  currentContent?: string;
  latestContent?: string;
  latestVersion?: number;
  baselineVersion?: number;
}): boolean => {
  // Already showing the DB's content - nothing to sync.
  if (params.latestContent === params.currentContent) return false;

  // Content differs: adopt only a strictly newer version than the pinned baseline, so the
  // stale read during the persist race cannot downgrade the just-opened version.
  return (params.latestVersion ?? 0) > (params.baselineVersion ?? 0);
};

/**
 * Decides whether the opened artifact should be stamped with the persisted version without
 * touching its content. Cards open the viewer with no version, so when the shown content already
 * equals the persisted latest the sync guard adopts nothing and the header would sit at its
 * default of 1. Content must match exactly, so a stale read racing a save (different content)
 * never qualifies, and the version only ever moves forward.
 */
export const shouldStampPersistedVersion = (params: {
  currentContent?: string;
  latestContent?: string;
  currentVersion?: number;
  latestVersion?: number;
}): boolean =>
  params.latestVersion !== undefined &&
  params.latestContent !== undefined &&
  params.currentContent === params.latestContent &&
  params.latestVersion > (params.currentVersion ?? 0);

/**
 * Decides whether a new saved version of `artifactId` means the open artifact must be restored.
 * Sending a message clears `artifactData` while the tab stays on screen, and the viewer only reads
 * the saved artifact through `artifactData`, so without restoring it a tab that is still shown
 * never sees the new version. Another tab, or an artifactData that already is this artifact, needs
 * nothing.
 */
export const shouldRestoreOpenArtifact = (params: {
  shownItemId?: string;
  openArtifactId?: string;
  artifactId: string;
}): boolean => params.shownItemId === params.artifactId && params.openArtifactId !== params.artifactId;

/**
 * Decides whether an empty KnowledgeViewer may push the layout to `hide`.
 *
 * An empty pane is only collapse-worthy once it has actually SHOWN items in the current
 * session - that is the "files were deleted / artifacts cleared" case `autoHideOnEmpty` was
 * written for. A pane that has been empty since it mounted must stay open: that is an explicit
 * "Open Knowledge Base" click on an empty session, and it is also every reload or session
 * switch, where the sources are still loading asynchronously.
 *
 * We deliberately do NOT key this on whether a session id is present: `currentSessionId` comes
 * from SessionsContext and starts null on a cold load, only settling after `changeSession`
 * resolves, so a hydrating session is indistinguishable from a genuinely session-less page.
 * Collapsing on a null id re-creates the very reload bug this guards against. Hosts that must
 * never auto-collapse pass `autoHideOnEmpty={false}` (DataLakeRailViewer, AdminPage).
 *
 * Extracted as a pure predicate so the decision is unit-testable without mounting the viewer,
 * which drags in the websocket/session/artifact chain (the seam established by
 * shouldSyncArtifactFromDb above).
 */
export const shouldAutoHideKnowledgePane = (params: {
  isEmpty: boolean;
  hasShownItems: boolean;
  autoHideOnEmpty: boolean;
}): boolean => params.autoHideOnEmpty && params.isEmpty && params.hasShownItems;

/**
 * Whether this render's content may arm the "has shown items" latch.
 *
 * `hasSelected` is the pane's own non-empty signal. On the render where `currentSessionId`
 * flips, the previous session's transient sources (recentArtifacts, previewFile) are still in
 * hand for one commit - they are cleared a commit later - so they must not arm the latch for
 * the new session. But rejecting ALL content on that render also throws away the new session's
 * own cached items: react-query hands a warm session's file list back synchronously, and the
 * effect only re-runs on a LENGTH change, so a return to an already-cached session would leave
 * the latch permanently disarmed and its delete-all would no longer auto-collapse.
 *
 * Hence the split: `hasTrustedItems` is content that describes the CURRENT render - the
 * session-keyed workbench/message files, plus the user/global-scoped system prompt files
 * (which are not session-transient, so a session change cannot make them stale). That is
 * trusted even on the change render; the transient rest still waits for a session-stable
 * render.
 */
export const shouldArmKnowledgePaneLatch = (params: {
  hasSelected: boolean;
  hasTrustedItems: boolean;
  sessionChanged: boolean;
}): boolean => params.hasSelected && (params.hasTrustedItems || !params.sessionChanged);

const isMarkdownFile = (item: KnowledgeItem | undefined) => {
  if (!item || item.type !== 'file') return false;
  const mime = item.content.mimeType;
  return (
    mime === SupportedFabFileMimeTypes.TXT_MARKDOWN ||
    mime === SupportedFabFileMimeTypes.TXT_MD_LEGACY ||
    mime === 'text/mdx' ||
    (mime === SupportedFabFileMimeTypes.TXT_PLAIN && item.content.fileName.match(/\.mdx?$/))
  );
};

// docx/xlsx are AI-editable via the binary round-trip path (kept in sync with
// isAiEditableOfficeMime in @bike4mind/utils, which the /edit route enforces server-side).
const isAiEditableOfficeFile = (item: KnowledgeItem | undefined) => {
  if (!item || item.type !== 'file') return false;
  const mime = item.content.mimeType;
  return mime === SupportedFabFileMimeTypes.DOCX || mime === SupportedFabFileMimeTypes.XLSX;
};

const isAiEditableFile = (item: KnowledgeItem | undefined) => isMarkdownFile(item) || isAiEditableOfficeFile(item);

// Text edits gate on 50 KB of content; Office files gate on a larger BINARY size because the
// real content-size limit is enforced server-side on the extracted text representation.
const AI_EDIT_TEXT_SIZE_LIMIT = 50 * 1024;
const AI_EDIT_OFFICE_SIZE_LIMIT = 5 * 1024 * 1024;

const isWithinSizeLimit = (item: KnowledgeItem) => {
  if (!item || item.type !== 'file') return false;
  const limit = isAiEditableOfficeFile(item) ? AI_EDIT_OFFICE_SIZE_LIMIT : AI_EDIT_TEXT_SIZE_LIMIT;
  return item.content.fileSize < limit;
};

const buttonTooltipTitle = (item: KnowledgeItem) => {
  if (!isWithinSizeLimit(item)) return 'Edit with AI disabled. File is too large.';
  if (!isAiEditableFile(item)) return 'Edit with AI disabled. This file type is not supported.';
  return 'Edit with AI';
};

/** The version a PUT /api/artifacts/[id] landed on (`{ artifact: { version } }`), else the fallback's. */
const savedVersionOf = (response: { data?: { artifact?: { version?: unknown } } }, fallback: { version: number }) => {
  const version = response.data?.artifact?.version;
  return typeof version === 'number' ? version : fallback.version;
};

interface KnowledgeViewerProps {
  /** When true (default), auto-hides the layout when no knowledge items or artifacts exist. Set to false for pages like /opti that manage their own layout. */
  autoHideOnEmpty?: boolean;
  /**
   * When false, hides the layout-switching ButtonGroup (vertical/horizontal/pip/floating/noAI);
   * Close stays. For mounts on hosts whose global layout must not change - a docked-chat host
   * renders its chat 0x0 in any non-docked layout and nothing on that surface restores it
   * (see DataLakeRailViewer).
   */
  showLayoutControls?: boolean;
  /**
   * The notebook id the host is opening. It is known before SessionsContext settles its own
   * `currentSessionId`, and is used only to pick the restoring state over the empty copy on a reload.
   */
  routeSessionId?: string | null;
}

const KnowledgeViewer: React.FC<KnowledgeViewerProps> = ({
  autoHideOnEmpty = true,
  showLayoutControls = true,
  routeSessionId,
}) => {
  const { currentSession, currentSessionId } = useSessions();
  const workBenchFiles = useWorkBenchFiles(currentSessionId);
  const workBenchHydrated = useWorkBenchStore(state => state.sessionStates[currentSessionId ?? '']?.hydrated ?? false);
  const { systemFiles, isLoading: systemFilesLoading } = useSystemPromptFiles();
  const { subscribeToAction } = useWebsocket();
  const applySavedFile = useApplySavedFabFile(currentSessionId);

  // Files attached to individual messages
  const messageFiles = useMessageFiles(currentSessionId);
  // Whether the query useMessageFiles runs has answered (data or error, as isFetched), read from
  // the cache rather than through a second observer, whose options would overwrite that query's.
  const queryClient = useQueryClient();
  const subscribeToQueryCache = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient]
  );
  const messageFilesFetched = useSyncExternalStore(subscribeToQueryCache, () => {
    const state = queryClient.getQueryState(fabFileKeys.ownBySession(currentSessionId ?? ''));
    return !!state && (state.dataUpdateCount > 0 || state.errorUpdateCount > 0);
  });

  const pendingMessageFilesRaw = useSessionLayout(s => s.pendingMessageFiles);
  const pendingMessageFiles = useMemo(() => pendingMessageFilesRaw || [], [pendingMessageFilesRaw]);

  const [isLoading, setIsLoading] = useState(false);
  const [hasCopied, setHasCopied] = useState(false);
  const copyRequest = useRef<AbortController | null>(null);
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadedFileText = useRef<string | undefined>(undefined);
  const setLoadedFileText = useCallback((text: string | undefined) => {
    loadedFileText.current = text;
  }, []);
  const cancelCopy = useCallback(() => {
    copyRequest.current?.abort();
    clearTimeout(copyResetTimer.current);
  }, []);
  const [isPreparingDownload, setIsPreparingDownload] = useState(false);
  // Publish-and-share for the artifact currently in the viewer.
  const shareUser = useUser(s => s.currentUser);
  const teamOrg = useTeamOrg();
  const { publishAndShare: publishAndShareArtifact, modal: artifactShareModal } = usePublishShare();
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isDiffPreviewOpen, setIsDiffPreviewOpen] = useState(false);
  const [editPreview, setEditPreview] = useState<EditPreviewState | null>(null);
  const [fileRefreshKey, setFileRefreshKey] = useState(0);
  const [showBlogPreviewModal, setShowBlogPreviewModal] = useState(false);
  const [blogPreviewContent, setBlogPreviewContent] = useState<string>('');
  const [blogPreviewTitle, setBlogPreviewTitle] = useState<string>('');
  const [blogPreviewSummary, setBlogPreviewSummary] = useState<string>('');
  const [blogPreviewTags, setBlogPreviewTags] = useState<string[]>([]);
  const model = useLLM(s => s.model);
  const artifactData = useSessionLayout(s => s.artifactData);
  const recentArtifacts = useSessionLayout(s => s.recentArtifacts);
  const selectedArtifactId = useSessionLayout(s => s.selectedArtifactId);
  const previewFile = useSessionLayout(s => s.previewFile);
  const { canUseAdminTools } = useAdminTools();
  const exportActionsDisabled = useSessionExportActionsDisabled();
  const contentRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const { selectedTabIndex: storedTabIndex, showLineNumbers } = useKnowledgeViewer();
  const layout = useSessionLayout(s => s.layout);
  const layoutRestoredOnLoad = useSessionLayout(s => s.layoutRestoredOnLoad);
  const [markdownDownload, setMarkdownDownload] = useState<{ fileUrl: string; content: string }>();
  const [migratedArtifactIds] = useState<Set<string>>(new Set());

  // Track previous session ID to detect actual session changes
  const prevSessionIdRef = useRef(currentSessionId);
  const liveSessionIdRef = useRef(currentSessionId);
  useEffect(() => {
    liveSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  // Auto-hide bookkeeping: whether the pane has shown items since the last session change, and
  // the session that latch belongs to. See shouldAutoHideKnowledgePane.
  const hasShownItemsRef = useRef(false);
  const autoHideSessionRef = useRef(currentSessionId);

  // Fetch latest artifact data if it's a Quest 4 artifact
  const isQuest4Artifact = artifactData?.id && artifactData.id.startsWith('artifact_');

  const { isPersisted: isArtifactPersistedState } = useArtifactPersistence(isQuest4Artifact ? artifactData?.id : null);

  const { data: latestArtifact } = useArtifact(
    isQuest4Artifact && isArtifactPersistedState === true ? artifactData?.id : null,
    {
      includeContent: true,
      includeVersions: false,
    }
  );

  // Ref tracks the last updated version to prevent infinite loops.
  const lastUpdatedVersionRef = React.useRef<number | undefined>(undefined);
  // The artifact id (and DB version at that moment) that the currently-shown content was
  // pinned to. Captured on (re)open so shouldSyncArtifactFromDb only adopts a strictly newer
  // persisted version, never the stale read during the async persist race (#457).
  const syncArtifactIdRef = React.useRef<string | undefined>(undefined);
  const syncBaselineVersionRef = React.useRef<number | undefined>(undefined);

  const carriedVersion = (artifactData?.content as { version?: number } | undefined)?.version;

  useEffect(() => {
    if (latestArtifact?.artifact.id && artifactData?.id && artifactData.id === latestArtifact.artifact.id) {
      // On switching to a different artifact, pin the baseline to the DB version present now
      // (the version the just-opened content sits at or ahead of) and reset loop tracking.
      // Re-baseline keys on the artifact id only, NOT on close/reopen of the same id. That is
      // safe because handleOpenInViewer invalidates the ['artifact', id] query on open and the
      // "content matches" short-circuit in shouldSyncArtifactFromDb covers a same-id reopen; a
      // refactor that removes either precondition must also re-pin the baseline on reopen.
      if (syncArtifactIdRef.current !== artifactData.id) {
        syncArtifactIdRef.current = artifactData.id;
        syncBaselineVersionRef.current = latestArtifact.artifact.version;
        lastUpdatedVersionRef.current = undefined;
      }

      // All Quest4 persisted artifact types share one envelope shape (id, type,
      // title, content, metadata, createdAt, updatedAt) and carry string content.
      // 'recharts' is excluded: its content is JSON (application/json) and is not
      // synced through this path, so it does not participate in KB artifact updates.
      const persistedTypes = ['react', 'html', 'svg', 'mermaid', 'python', 'lattice'] as const;
      type PersistedType = (typeof persistedTypes)[number];
      const isPersistedType = (persistedTypes as readonly string[]).includes(artifactData.type);

      // Loose cast: all persisted artifact shapes agree on `content: string`.
      const currentArtifact = artifactData.content as { content?: string; version?: number };

      // Runs before the unchanged-version early return: a same-id reopen swaps in versionless
      // content while the DB version is unchanged, and must still be stamped. Idempotent, so the
      // carried-version dep below cannot loop.
      if (
        isPersistedType &&
        shouldStampPersistedVersion({
          currentContent: currentArtifact.content,
          latestContent: latestArtifact.content?.content,
          currentVersion: currentArtifact.version,
          latestVersion: latestArtifact.artifact.version,
        })
      ) {
        setSessionLayout({
          layout: useSessionLayout.getState().layout,
          artifactData: {
            type: artifactData.type,
            content: {
              ...(artifactData.content as Record<string, unknown>),
              version: latestArtifact.artifact.version,
            },
            mimeType: artifactData.mimeType,
            id: artifactData.id,
            ...(artifactData.reactGroup && { reactGroup: artifactData.reactGroup }),
          } as ArtifactData,
          selectedArtifactId: artifactData.id,
        });
        return;
      }

      if (lastUpdatedVersionRef.current === latestArtifact.artifact.version) {
        return;
      }

      // Skip when nothing changed (avoids an infinite loop) and never regress to an older
      // persisted version - see shouldSyncArtifactFromDb for the #457 rationale.
      const needsUpdate = shouldSyncArtifactFromDb({
        currentContent: currentArtifact.content,
        latestContent: latestArtifact.content?.content,
        latestVersion: latestArtifact.artifact.version,
        baselineVersion: syncBaselineVersionRef.current,
      });

      if (!needsUpdate) {
        // Advance the ref even when skipping, so this version is not rechecked.
        lastUpdatedVersionRef.current = latestArtifact.artifact.version;
        return;
      }

      if (isPersistedType && artifactData.content) {
        lastUpdatedVersionRef.current = latestArtifact.artifact.version;
        // Adopting a strictly newer version - advance the pinned baseline to it.
        syncBaselineVersionRef.current = latestArtifact.artifact.version;

        // Generic persisted-artifact envelope. Each concrete type (ReactArtifact,
        // HtmlArtifact, etc.) has this shape plus type-specific metadata; keep the
        // existing metadata and override fields from the DB response.
        const previous = artifactData.content as Record<string, unknown>;
        const updatedContent = {
          ...previous,
          id: latestArtifact.artifact.id, // actual persisted ID, with timestamp
          type: artifactData.type as PersistedType,
          title: latestArtifact.artifact.title || (previous.title as string | undefined),
          content: latestArtifact.content?.content || (previous.content as string | undefined),
          metadata: latestArtifact.artifact.metadata || previous.metadata,
          updatedAt: latestArtifact.artifact.updatedAt || previous.updatedAt,
          version: latestArtifact.artifact.version,
          // any: Union of persisted artifact types share this envelope; a precise
          // discriminated-union construction would require a large switch for no
          // runtime benefit.
        } as any;

        setSessionLayout({
          layout: useSessionLayout.getState().layout,
          artifactData: {
            type: artifactData.type,
            content: updatedContent,
            mimeType: artifactData.mimeType,
            id: latestArtifact.artifact.id, // Use the actual persisted ID
            ...(artifactData.reactGroup && { reactGroup: artifactData.reactGroup }),
          },
          selectedArtifactId: artifactData.id,
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    latestArtifact?.artifact.id,
    latestArtifact?.artifact.version,
    latestArtifact?.content?.content,
    artifactData?.id,
    artifactData?.type,
    // artifactData.content is omitted deliberately: including it loops forever.
    // Changes to it are detected inside the effect instead; only its version is a dep so a
    // reopen that drops the stamped version re-runs the stamp.
    carriedVersion,
    artifactData?.mimeType,
    latestArtifact?.artifact.title,
    latestArtifact?.artifact.updatedAt,
    latestArtifact?.artifact.metadata,
  ]); // list specific properties, not whole objects

  // Clean up legacy artifacts from localStorage when they've been migrated
  useEffect(() => {
    if (artifactData?.id && artifactData.type === 'react') {
      const isLegacyId = !artifactData.id.startsWith('artifact_');

      // If this is a legacy ID that we've already migrated, clear it
      if (isLegacyId && migratedArtifactIds.has(artifactData.id)) {
        setSessionLayout({
          artifactData: undefined,
          selectedArtifactId: undefined,
        });
      }
    }
  }, [artifactData?.id, artifactData?.type, migratedArtifactIds]);

  const knowledgeItems = useMemo(() => {
    const items: KnowledgeItem[] = [];

    // Add workbench files
    workBenchFiles.forEach(file => {
      items.push({
        id: file.id,
        type: 'file' as const,
        content: file,
        title: file.fileName,
        timestamp: file.createdAt ? new Date(file.createdAt).getTime() : 0, // Use 0 instead of Date.now() for stability
      });
    });

    // Add system prompt files
    systemFiles.forEach(file => {
      items.push({
        id: `system-${file.id}`, // Prefix to distinguish from workbench files
        type: 'file' as const,
        content: file,
        title: `[System] ${file.fileName}`,
        timestamp: file.createdAt ? new Date(file.createdAt).getTime() : 0, // Use 0 instead of Date.now() for stability
      });
    });

    // Add message files (files attached to individual messages, not the session)
    messageFiles.forEach(file => {
      items.push({
        id: file.id,
        type: 'file' as const,
        content: file,
        title: file.fileName,
        timestamp: file.createdAt ? new Date(file.createdAt).getTime() : 0,
      });
    });

    // Add completed pending message files (files being uploaded but not yet sent)
    // Filter out duplicates - only add if not already in messageFiles
    const messageFileIds = new Set(messageFiles.map(f => f.id));
    const workBenchFileIds = new Set(workBenchFiles.map(f => f.id));
    const systemFileIds = new Set(systemFiles.map(f => f.id));

    pendingMessageFiles
      .filter(item => item.status === 'complete')
      .forEach(item => {
        // Skip if already in messageFiles, workBenchFiles, or systemFiles
        if (
          messageFileIds.has(item.fabFile.id) ||
          workBenchFileIds.has(item.fabFile.id) ||
          systemFileIds.has(item.fabFile.id)
        ) {
          return;
        }
        items.push({
          id: item.fabFile.id,
          type: 'file' as const,
          content: item.fabFile,
          title: item.fabFile.fileName,
          timestamp: item.fabFile.createdAt ? new Date(item.fabFile.createdAt).getTime() : 0,
        });
      });

    // Data-lake View preview: a file being looked at WITHOUT being attached to the session
    // (see useSessionLayout.previewFile). Skipped when the same file already has a tab through
    // any attached list, so attaching a previewed file never duplicates it.
    if (
      previewFile &&
      !workBenchFileIds.has(previewFile.id) &&
      !systemFileIds.has(previewFile.id) &&
      !messageFileIds.has(previewFile.id)
    ) {
      items.push({
        id: previewFile.id,
        type: 'file' as const,
        content: previewFile,
        title: previewFile.fileName,
        timestamp: previewFile.createdAt ? new Date(previewFile.createdAt).getTime() : 0,
      });
    }

    // Stable timestamp derived from the artifact ID (avoids infinite loops).
    // IDs follow artifact_type_identifier_timestamp_index; extract the timestamp part.
    const getStableTimestamp = (id: string): number => {
      const parts = id.split('_');
      if (parts.length >= 4 && !isNaN(Number(parts[3]))) {
        return Number(parts[3]);
      }
      // Fallback: use a hash of the ID for stability
      return id.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
    };

    // Add all recentArtifacts to knowledgeItems
    recentArtifacts.forEach(artifact => {
      const artifactTimestamp = getStableTimestamp(artifact.id);

      switch (artifact.type) {
        case 'questmaster':
          items.push({
            id: artifact.id,
            type: 'questmaster',
            content: typeof artifact.content === 'string' ? artifact.content : '',
            title: 'Quest Plan',
            timestamp: artifactTimestamp,
          });
          break;
        case 'code':
          items.push({
            id: artifact.id,
            type: 'code',
            content: artifact.content as CodeArtifactData,
            title: (artifact.content as CodeArtifactData).title || 'Code',
            timestamp: artifactTimestamp,
          });
          break;
        case 'mermaid':
          items.push({
            id: artifact.id,
            type: 'mermaid',
            content: artifact.content as MermaidArtifact,
            title: (artifact.content as MermaidArtifact).title || 'Mermaid',
            timestamp: artifactTimestamp,
          });
          break;
        case 'recharts':
          items.push({
            id: artifact.id,
            type: 'recharts',
            content: artifact.content as RechartsArtifact,
            title: (artifact.content as RechartsArtifact).title || 'Interactive Chart',
            timestamp: artifactTimestamp,
          });
          break;
        case 'chess':
          items.push({
            id: artifact.id,
            type: 'chess',
            content: artifact.content as ChessArtifact,
            title: (artifact.content as ChessArtifact).title || 'Chess Game',
            timestamp: artifactTimestamp,
          });
          break;
        case 'react': {
          const reactArtifact = artifact.content as ReactArtifact;

          // Only use latestArtifact if it belongs to this React artifact.
          const isLatestArtifactForThisReact =
            latestArtifact?.artifact.id === reactArtifact.id && artifactData?.type === 'react';
          const artifactId = isLatestArtifactForThisReact ? latestArtifact.artifact.id : reactArtifact.id;

          items.push({
            id: artifactId,
            type: 'react' as const,
            content: {
              ...reactArtifact,
              id: artifactId,
            },
            title: reactArtifact.title || 'React Component',
            timestamp: reactArtifact.createdAt
              ? new Date(reactArtifact.createdAt).getTime()
              : getStableTimestamp(artifactId),
            reactGroup: artifact.reactGroup,
          });
          break;
        }
        case 'html':
          items.push({
            id: artifact.id,
            type: 'html',
            content: artifact.content as HtmlArtifact,
            title: (artifact.content as HtmlArtifact).title || 'HTML Page',
            timestamp: artifactTimestamp,
          });
          break;
        case 'svg':
          items.push({
            id: artifact.id,
            type: 'svg',
            content: artifact.content as SvgArtifact,
            title: (artifact.content as SvgArtifact).title || 'SVG Graphic',
            timestamp: artifactTimestamp,
          });
          break;
        case 'lattice':
          items.push({
            id: artifact.id,
            type: 'lattice',
            content: artifact.content as LatticeArtifact,
            title: (artifact.content as LatticeArtifact).title || 'Financial Model',
            timestamp: artifactTimestamp,
          });
          break;
        case 'python':
          items.push({
            id: artifact.id,
            type: 'python',
            content: artifact.content as PythonArtifact,
            title: (artifact.content as PythonArtifact).title || 'Python Script',
            timestamp: artifactTimestamp,
          });
          break;
        default:
          break;
      }
    });

    // Sort by timestamp, newest first
    items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    recentArtifacts,
    workBenchFiles,
    systemFiles,
    messageFiles,
    pendingMessageFiles,
    previewFile,
    latestArtifact?.artifact.id,
  ]);

  // The stored index outlives a notebook switch. Clamped on read, not reset, so a list that is still
  // loading cannot discard the user's choice.
  const selectedTabIndex = storedTabIndex < knowledgeItems.length ? storedTabIndex : 0;

  // Content safe to trust on a session-change render: the workbench store is a per-session map
  // and the message-file react-query key includes the session id (session-keyed), while system
  // prompt files are user/global-scoped and cannot carry the previous session's data. Kept as a
  // primitive so the auto-hide effect can depend on it without re-running on every array
  // identity change. See shouldArmKnowledgePaneLatch.
  const trustedItemCount = workBenchFiles.length + messageFiles.length + systemFiles.length;

  // Effect: Reset view when no selection
  useEffect(() => {
    // On a session change, drop the "has shown items" latch so the previous session's items -
    // which can still be in hand for one commit - cannot mark the new session as having shown
    // items (and therefore as safe to auto-hide when empty).
    const sessionChanged = autoHideSessionRef.current !== currentSessionId;
    if (sessionChanged) {
      autoHideSessionRef.current = currentSessionId;
      hasShownItemsRef.current = false;
    }

    // Also check recentArtifacts: knowledgeItems is briefly empty during the
    // re-render after clicking a code block, which would otherwise race.
    const hasSelected = knowledgeItems.length > 0 || recentArtifacts.length > 0;

    if (shouldArmKnowledgePaneLatch({ hasSelected, hasTrustedItems: trustedItemCount > 0, sessionChanged })) {
      hasShownItemsRef.current = true;
    }

    if (!hasSelected) {
      // Functional update, applied only when the value actually changes.
      setKnowledgeViewer(state => {
        if (state.selectedTabIndex !== 0) {
          return { ...state, selectedTabIndex: 0 };
        }
        return state;
      });

      // Only auto-hide if enabled (default) AND the pane was emptied after showing items.
      // Pages like /opti disable this to keep their floatingChat layout stable.
      if (
        shouldAutoHideKnowledgePane({
          isEmpty: !hasSelected,
          hasShownItems: hasShownItemsRef.current,
          autoHideOnEmpty,
        })
      ) {
        const currentLayout = useSessionLayout.getState().layout;
        if (currentLayout !== 'hide') {
          setSessionLayout({ layout: 'hide' });
        }
      }
    }
  }, [knowledgeItems.length, recentArtifacts.length, trustedItemCount, autoHideOnEmpty, currentSessionId]); // Also watch recentArtifacts to prevent hiding during state updates

  // A pane restored open on page load comes back without its artifact tabs (recentArtifacts is
  // not persisted), so once the notebook's own sources have settled with nothing to show, close it
  // rather than tell the user the notebook is empty. Decided once per load; a pane opened by hand
  // never carries the marker and keeps the empty state. Pinned workbench files load a round-trip
  // after the session doc, so retain the marker until that session's workbench fetch has settled.
  const knowledgeIds = currentSession?.id === currentSessionId ? currentSession?.knowledgeIds : undefined;
  useEffect(() => {
    if (!layoutRestoredOnLoad || !autoHideOnEmpty) return;
    if (!Array.isArray(knowledgeIds) || !messageFilesFetched || systemFilesLoading) return;
    if (knowledgeIds.length > 0 && !workBenchHydrated) return;
    const hasContent = knowledgeItems.length > 0 || recentArtifacts.length > 0 || knowledgeIds.length > 0;
    if (hasContent) {
      useSessionLayout.setState({ layoutRestoredOnLoad: false });
    } else {
      setSessionLayout({ layout: 'hide' });
    }
  }, [
    layoutRestoredOnLoad,
    autoHideOnEmpty,
    knowledgeIds,
    workBenchHydrated,
    messageFilesFetched,
    systemFilesLoading,
    knowledgeItems.length,
    recentArtifacts.length,
  ]);

  // Effect: Auto-switch tab when selectedArtifactId changes.
  useEffect(() => {
    if (!selectedArtifactId) return;

    const targetIndex = knowledgeItems.findIndex(item => item.id === selectedArtifactId);

    if (targetIndex !== -1 && targetIndex !== selectedTabIndex) {
      // Only update when different, to prevent infinite loops.
      setKnowledgeViewer({ selectedTabIndex: targetIndex });
    }
  }, [selectedArtifactId, knowledgeItems, selectedTabIndex]);

  // Effect: Clear artifacts when switching notebooks/sessions (fixes "knowledge preview goes blank" issue)
  useEffect(() => {
    // Only clear if session ID actually changed (not just on re-render)
    if (prevSessionIdRef.current !== currentSessionId) {
      clearRecentArtifacts();
      // The data-lake View preview is just as session-transient: leaving it set would surface a
      // stale "just looking" tab inside a different notebook's viewer.
      clearSessionScopedViewerState();
      prevSessionIdRef.current = currentSessionId;
    }
  }, [currentSessionId]);

  // Effect: Subscribe to streaming updates
  useEffect(() => {
    if (!currentSessionId) return;

    // Read current artifactData via getState so it is not an effect dependency.
    const getCurrentArtifactData = () => useSessionLayout.getState().artifactData;

    const unsubscribe = subscribeToAction('streamed_chat_completion', async (msg: IMessageDataToClient) => {
      if (msg.action !== 'streamed_chat_completion') return;
      if (!msg.quest || msg.quest.sessionId !== currentSessionId) return;

      const currentArtifactData = getCurrentArtifactData();
      if (!currentArtifactData?.type) return;

      // Safe to type-assert now that the action has been checked.
      const streamedMsg = msg as z.infer<typeof StreamedChatCompletionAction>;
      setIsLoading(!!streamedMsg.statusMessage);

      if (currentArtifactData.type === 'code' && currentArtifactData.id) {
        // Code artifacts need no update during streaming; a no-op here avoids a loop.
      }
    });

    return () => unsubscribe();
  }, [currentSessionId, subscribeToAction]); // stable dependencies only

  // Memoize the current item to prevent infinite loops.
  const currentItem = useMemo(() => {
    return knowledgeItems[selectedTabIndex];
  }, [knowledgeItems, selectedTabIndex]);
  const selectedFile = currentItem?.type === 'file' ? currentItem.content : undefined;
  useLayoutEffect(() => {
    setHasCopied(false);
    return cancelCopy;
  }, [cancelCopy, currentSessionId, currentItem?.id, currentItem?.type, selectedFile?.fileUrl, fileRefreshKey, layout]);

  const restoreOpenArtifact = React.useCallback(
    (artifactId: string) => {
      if (
        currentItem &&
        shouldRestoreOpenArtifact({
          shownItemId: currentItem.id,
          openArtifactId: useSessionLayout.getState().artifactData?.id,
          artifactId,
        })
      ) {
        saveOpenArtifactContent(artifactId, currentItem.content as ArtifactData['content']);
      }
    },
    [currentItem]
  );
  useRefreshArtifactOnNewVersion(restoreOpenArtifact);
  useOpenArtifactFollowsReplies({ sessionId: currentSessionId, shownItemId: currentItem?.id, subscribeToAction });

  const markdownFile = currentItem?.type === 'file' && isMarkdownFile(currentItem) ? currentItem.content : undefined;
  const { id: markdownFileId, mimeType: markdownMimeType } = markdownFile ?? {};
  const { fileUrl: markdownFileUrl } = useFileUrlWhenReady(markdownFile, markdownFile?.fileUrl);
  const loadedMarkdown = markdownDownload?.fileUrl === markdownFileUrl ? markdownDownload : undefined;
  useEffect(() => {
    if (!markdownFileId || !markdownFileUrl) return;

    const controller = new AbortController();
    const { signal } = controller;
    void readFabFileText({
      id: markdownFileId,
      fileUrl: markdownFileUrl,
      mimeType: markdownMimeType,
      bustCache: fileRefreshKey > 0,
      signal,
    })
      .then(content => {
        if (!signal.aborted) setMarkdownDownload({ fileUrl: markdownFileUrl, content });
      })
      .catch(error => {
        if (!signal.aborted) console.error('Error loading Markdown for download:', error);
      });
    return () => controller.abort();
  }, [markdownFileId, markdownFileUrl, markdownMimeType, fileRefreshKey]);

  const handleTabChange = (event: React.SyntheticEvent<Element, Event> | null, newValue: string | number | null) => {
    if (newValue === null) return;

    const newIndex = Number(newValue);
    setKnowledgeViewer(state => ({ ...state, selectedTabIndex: newIndex }));

    // Sync selectedArtifactId to prevent auto-switch from overriding manual selection
    const selectedItem = knowledgeItems[newIndex];
    if (selectedItem) {
      setSessionLayout({ selectedArtifactId: selectedItem.id });
    }
  };

  // An Office edit returns a text representation, not the file's content, and its tile has no preview.
  const updateAttachedTile = (item: KnowledgeItem, fileId: string, text: string) => {
    if (!isAiEditableOfficeFile(item)) replacePendingFileText(fileId, text);
  };

  // An edit moves the file to a new storage path, which kills the link every open copy holds, so
  // the fresh file replaces it in each source knowledgeItems reads. A new chat's files sit under ''.
  const refreshEditedFile = async (fileId: string) => {
    try {
      applySavedFile(await getFabFileByIdFromServer(fileId));
    } catch (error) {
      // The edit is already saved, so a failed refresh must not report it as failed.
      console.error('Failed to refresh the edited file:', error);
      setMarkdownDownload(undefined);
    }
    // SessionsContext rebuilds a notebook's files from the cached file list, which still holds the dead link.
    queryClient.invalidateQueries({ queryKey: fabFileKeys.all });
    setFileRefreshKey(prev => prev + 1);
  };

  const handleEditSubmit = async (instruction: string, options: EditOptions) => {
    const currentItem = knowledgeItems[selectedTabIndex];
    if (!currentItem || currentItem.type !== 'file') return;

    const fileId = currentItem.content.id;
    const requestSessionId = currentSessionId;

    try {
      const response = await api.post(`/api/fabfiles/${fileId}/edit`, {
        instruction,
        preserveFormatting: options.preserveFormatting,
        applyImmediately: options.applyImmediately,
        model,
        // Only send sessionId if it exists, backend will handle null case
        ...(currentSessionId && { sessionId: currentSessionId }),
      });

      const modified: unknown = response.data?.modified;
      if (options.applyImmediately) {
        if (typeof modified === 'string') updateAttachedTile(currentItem, fileId, modified);
        await refreshEditedFile(fileId);
        toast.success('Edit applied successfully');
      } else if (options.returnDiff) {
        if (liveSessionIdRef.current !== requestSessionId) return;
        if (typeof modified !== 'string') throw new Error('Edit response has no modified content');
        setEditPreview({ result: response.data, item: currentItem });
        setIsDiffPreviewOpen(true);
        setIsEditDialogOpen(false);
      }
    } catch (error) {
      console.error('Edit failed:', error);
      toast.error(
        getInsufficientCreditsMessage(error) ?? serverStorageLimitMessage(error) ?? 'Failed to generate edit'
      );
      throw error; // Re-throw to let EditFileDialog handle it
    }
  };

  const handleApplyEdit = async () => {
    if (!editPreview) return;

    const { result, item } = editPreview;
    const fileId = item.content.id;

    try {
      await api.post(`/api/fabfiles/${fileId}/apply-edit`, {
        newContent: result.modified,
      });

      updateAttachedTile(item, fileId, result.modified);
      setIsDiffPreviewOpen(false);
      setEditPreview(null);

      await refreshEditedFile(fileId);
      toast.success('Changes applied successfully');
    } catch (error) {
      console.error('Apply edit failed:', error);
      toast.error(serverStorageLimitMessage(error) ?? 'Failed to apply changes');
    }
  };

  const handleRejectEdit = () => {
    setIsDiffPreviewOpen(false);
    setEditPreview(null);
  };

  const handlePublishClick = async () => {
    const currentItem = knowledgeItems[selectedTabIndex];
    if (!currentItem) return;

    let contentToPublish = '';

    switch (currentItem.type) {
      case 'file':
        try {
          const fetchedContent = await readFabFileText({
            id: currentItem.content.id,
            fileUrl: currentItem.content.fileUrl,
            mimeType: currentItem.content.mimeType,
            listingOnly: isListingOnly(currentItem.content),
          });
          contentToPublish = fetchedContent || '';
        } catch (error) {
          console.error('Error fetching file content:', error);
          toast.error('Failed to fetch file content');
          return;
        }
        break;
      case 'code':
        contentToPublish = currentItem.content.code;
        break;
      case 'mermaid':
        contentToPublish = `\`\`\`mermaid\n${currentItem.content.content}\n\`\`\``;
        break;
      case 'react':
        contentToPublish = `\`\`\`tsx\n${currentItem.content.content}\n\`\`\``;
        break;
      case 'html':
        contentToPublish = `\`\`\`html\n${currentItem.content.content}\n\`\`\``;
        break;
      case 'svg':
        contentToPublish = currentItem.content.content;
        break;
      case 'python':
        contentToPublish = `\`\`\`python\n${currentItem.content.content}\n\`\`\``;
        break;
      default:
        toast.error('Content type not supported for publishing');
        return;
    }

    setBlogPreviewContent(contentToPublish);

    // Pre-fill with notebook metadata if available
    if (currentSession) {
      setBlogPreviewTitle(currentSession.name || '');
      setBlogPreviewTags(currentSession.tags?.map(t => t.name) || []);
      const summary = currentSession.summary || '';
      setBlogPreviewSummary(summary.substring(0, 100));
    } else {
      setBlogPreviewTitle('');
      setBlogPreviewTags([]);
      setBlogPreviewSummary('');
    }

    setShowBlogPreviewModal(true);
  };

  // Publish the artifact in the viewer to a public /p/u link + open the share bar.
  // Extracts a string body per type (mirrors the copy handler); html/svg publish
  // as real pages, other source types as a code view.
  const handleShareArtifact = () => {
    const item = knowledgeItems[selectedTabIndex];
    if (!item) return;
    if (!shareUser?.id) {
      toast.error('You must be signed in to publish');
      return;
    }
    // Typed as the union, not `string`: the switch below only lets publishable kinds through, and the
    // publish wiring runs the elision detector, whose JS-bearing scans are gated on this value. A
    // widened `string` compiled fine and silently disabled those scans - narrow so a new unhandled
    // kind is a compile error here instead.
    const type: ArtifactType = item.type;
    let content = '';
    // ArtifactData is a union with no top-level `title`; each case below sets it
    // from the per-type content. Fall back to a generic title.
    let title = 'Shared artifact';
    switch (item.type) {
      case 'html':
        content = item.content.content;
        title = item.content.title || title;
        break;
      case 'svg':
        content = item.content.content;
        title = item.content.title || title;
        break;
      case 'code':
        content = item.content.code;
        title = item.content.title || title;
        break;
      case 'mermaid':
      case 'react':
      case 'lattice':
      case 'python':
        content = item.content.content;
        title = (item.content as { title?: string }).title || title;
        break;
      default:
        toast.error("This artifact type can't be published yet");
        return;
    }
    if (!content?.trim()) {
      toast.error('Nothing to publish in this artifact');
      return;
    }
    // The dialog detects a prior publication (via resolveExisting) and offers "update
    // existing" (a new version) vs "publish as new". Key BOTH the lookup and the publish
    // on the id of the exact tab being published (`item.id`, a stable artifact/file id),
    // NOT the session-layout active artifact (`artifactData`), which can be stale or
    // undefined on re-open and would fall back to an unstable positional index. A
    // positional id both misses the lookup AND gets written as source.artifactId,
    // corrupting the linkage. Mirrors the chat artifact-card path in ArtifactGallery.
    const artifactId = item.id;
    if (!artifactId) {
      toast.error('This artifact has no stable id to publish');
      return;
    }
    publishAndShareArtifact({
      title,
      ...(teamOrg ? { orgOption: { label: 'Team', hint: `Members of ${teamOrg.name}` } } : {}),
      ...buildArtifactPublishWiring({
        artifactId,
        type,
        content,
        title,
        userId: String(shareUser.id),
        orgId: teamOrg?.id,
        reactFiles: item.type === 'react' ? reactPublishFiles(item.reactGroup) : null,
      }),
    });
  };

  const handleCopy = async () => {
    if (!currentItem) return;

    cancelCopy();
    const request = new AbortController();
    copyRequest.current = request;
    const { signal } = request;
    setHasCopied(false);

    const copyText = async (text: string, successMessage: string) => {
      if (signal.aborted) return false;
      const ok = await copyToClipboard(text);
      if (signal.aborted) return false;
      if (ok) toast.success(successMessage);
      else toast.error('Failed to copy content');
      return ok;
    };

    let copied = false;
    switch (currentItem.type) {
      case 'file': {
        const file = currentItem.content;
        if (file.mimeType.startsWith('image/')) {
          if (!file.fileUrl) {
            toast.error('No file URL available');
            break;
          }
          try {
            const response = await fetch(file.fileUrl, { signal });
            if (!response.ok) {
              throw new Error(`Failed to fetch image: ${response.status}`);
            }
            const blob = await response.blob();
            if (signal.aborted) break;

            await navigator.clipboard.write([
              new ClipboardItem({
                [blob.type]: blob,
              }),
            ]);
            if (signal.aborted) break;
            toast.success('Image copied to clipboard');
            copied = true;
          } catch (error) {
            if (signal.aborted) break;
            console.error('Error copying image:', error);
            // Fallback to copying URL if image copy fails
            copied = await copyText(file.fileUrl, 'Image URL copied to clipboard');
          }
          break;
        }

        let text: string;
        try {
          // Reuse the text on screen and write during the click. Retry the read if the viewer
          // has yet to load the file or the previous download failed.
          text =
            loadedFileText.current ??
            (await readFabFileText({
              id: file.id,
              fileUrl: file.fileUrl,
              mimeType: file.mimeType,
              bustCache: fileRefreshKey > 0,
              signal,
              listingOnly: isListingOnly(file),
            }));
        } catch (error) {
          if (signal.aborted) break;
          console.error('Error fetching file content:', error);
          toast.error('Failed to fetch file content');
          break;
        }
        if (file.mimeType === 'application/json') {
          try {
            text = JSON.stringify(JSON.parse(text), null, 2);
          } catch {
            // Not valid JSON: copy it as it is.
          }
        }
        copied = await copyText(text, 'Content copied to clipboard');
        break;
      }
      case 'code':
        copied = await copyText(currentItem.content.code, 'Content copied to clipboard');
        break;
      case 'mermaid':
        copied = await copyText(currentItem.content.content, 'Content copied to clipboard');
        break;
      case 'react':
        copied = await copyText(currentItem.content.content, 'React component copied to clipboard');
        break;
      case 'html':
        copied = await copyText(currentItem.content.content, 'HTML content copied to clipboard');
        break;
      case 'svg':
        copied = await copyText(currentItem.content.content, 'SVG content copied to clipboard');
        break;
      case 'lattice':
        copied = await copyText(currentItem.content.content, 'Lattice model JSON copied to clipboard');
        break;
      case 'python':
        copied = await copyText(currentItem.content.content, 'Python script copied to clipboard');
        break;
    }

    // The check mark is the success signal, so it shows only once the clipboard holds the copy.
    if (!copied || signal.aborted) return;
    setHasCopied(true);
    copyResetTimer.current = setTimeout(() => setHasCopied(false), 2000);
  };

  const handleDownload = async () => {
    const currentItem = knowledgeItems[selectedTabIndex];
    if (!currentItem) return;

    switch (currentItem.type) {
      case 'file':
        if (currentItem.content.mimeType.startsWith('image/')) {
          if (!currentItem.content.fileUrl) {
            toast.error('No file URL available');
            return;
          }
          openInNewTab(currentItem.content.fileUrl);
        } else {
          const isHtmlFile = currentItem.content.mimeType === 'text/html';
          try {
            if (!currentItem.content.fileUrl) {
              toast.error('No file URL available');
              return;
            }
            if (isHtmlFile) setIsPreparingDownload(true);
            // Fetch raw binary data to preserve file integrity (not extracted text)
            const response = await fetch(currentItem.content.fileUrl);
            if (!response.ok) {
              throw new Error(`Download failed: ${response.status}`);
            }
            const blob = await response.blob();
            let data: Blob | string = blob;
            if (isHtmlFile) {
              // A saved HTML artifact still has root-relative library srcs that break off the app host.
              // Only a changed result replaces the blob, so an untouched file keeps its bytes and encoding.
              const text = await blob.text();
              const inlined = await inlineBlessedScripts(text);
              if (inlined !== text) data = inlined;
            }
            downloadData(data, currentItem.content.fileName, currentItem.content.mimeType);
          } catch (error) {
            console.error('Error fetching file content:', error);
            toast.error('Failed to download file');
          } finally {
            if (isHtmlFile) setIsPreparingDownload(false);
          }
        }
        break;
      case 'code':
        downloadFile(
          currentItem.content.code,
          `${currentItem.content.title || 'code'}.${currentItem.content.language || 'txt'}`,
          'text/plain'
        );
        break;
      case 'mermaid':
        downloadFile(currentItem.content.content, `${currentItem.content.title || 'diagram'}.mmd`, 'text/plain');
        break;
      case 'react':
        downloadFile(currentItem.content.content, `${currentItem.content.title || 'component'}.tsx`, 'text/typescript');
        break;
      case 'html':
        setIsPreparingDownload(true);
        try {
          downloadFile(
            await inlineBlessedScripts(currentItem.content.content),
            `${currentItem.content.title || 'page'}.html`,
            'text/html'
          );
        } finally {
          setIsPreparingDownload(false);
        }
        break;
      case 'svg':
        downloadFile(currentItem.content.content, `${currentItem.content.title || 'graphic'}.svg`, 'image/svg+xml');
        break;
      case 'lattice':
        downloadFile(currentItem.content.content, `${currentItem.content.title || 'model'}.json`, 'application/json');
        break;
      case 'python':
        downloadFile(currentItem.content.content, `${currentItem.content.title || 'script'}.py`, 'text/x-python');
        break;
    }
  };

  // An open-but-empty pane is still a pane: render it framed with copy and a Close affordance
  // rather than a blank rectangle. The file Select is intentionally omitted - with no options
  // and value={selectedTabIndex} it would misbehave.
  if (knowledgeItems.length === 0) {
    // A restored pane waits on the notebook's sources (the auto-hide effect above clears the flag once
    // they settle), so show a spinner rather than claim the notebook is empty. Without a session id
    // nothing loads and the flag never clears, so that case keeps the empty state. On a reload the
    // route id is known before the context's id, so it counts too - except an optimistic id, which
    // is never fetched or opened, so nothing would ever clear the flag.
    const pendingRouteSessionId = isOptimisticId(routeSessionId) ? null : routeSessionId;
    const isRestoring = layoutRestoredOnLoad && autoHideOnEmpty && !!(currentSessionId ?? pendingRouteSessionId);
    return (
      <Stack
        className="knowledge-viewer-container"
        data-testid={isRestoring ? 'knowledge-viewer-restoring' : 'knowledge-viewer-empty-state'}
        sx={(theme: Theme) => ({
          height: '100%',
          border: '1px solid',
          borderColor: theme.palette.divider,
          borderRadius: '8px',
          background: theme.palette.background.body,
          position: 'relative',
          overflow: 'hidden', // clips the header and content to the frame's 8px radius
        })}
      >
        <Box
          className="knowledge-viewer-header"
          sx={(theme: Theme) => ({
            borderBottom: '1px solid',
            borderColor: theme.palette.divider,
            p: '10px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            // Same 56px app-chrome band as the populated header beside the chat.
            minHeight: '56px',
            boxSizing: 'border-box',
            flexShrink: 0,
            backgroundColor: theme.palette.background.level1,
          })}
        >
          <Tooltip title="Close Knowledge Preview" disableInteractive>
            <IconButton
              size="sm"
              variant="soft"
              onClick={() => setSessionLayout({ layout: 'hide' })}
              data-testid="knowledge-viewer-empty-close"
              aria-label="Close Knowledge Preview"
            >
              <CloseIcon sx={{ fontSize: 16 }} />
            </IconButton>
          </Tooltip>
        </Box>

        <Box
          sx={{
            flexGrow: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '8px',
            p: 4,
            textAlign: 'center',
          }}
        >
          {isRestoring ? (
            <CircularProgress size="sm" aria-label="Loading notebook" />
          ) : (
            <>
              <MenuBookIcon sx={{ fontSize: 40, opacity: 0.4 }} />
              <Typography level="title-md">No files or artifacts yet</Typography>
              <Typography level="body-sm" sx={{ color: 'text.tertiary', maxWidth: '36ch' }}>
                Attach a file or generate an artifact and it will appear here.
              </Typography>
            </>
          )}
        </Box>
      </Stack>
    );
  }

  return (
    <Stack
      className="knowledge-viewer-container"
      sx={(theme: Theme) => ({
        height: '100%',
        border: '1px solid',
        borderColor: theme.palette.divider,
        borderRadius: '8px',
        background: theme.palette.background.body,
        position: 'relative',
        overflow: 'hidden', // clips the header and content to the frame's 8px radius
      })}
    >
      <Box
        className="knowledge-viewer-header"
        sx={(theme: Theme) => ({
          borderBottom: '1px solid',
          borderColor: theme.palette.divider,
          p: '10px',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          // Same 56px app-chrome band as the chat's SessionTop beside it. minHeight, not
          // height: on phones the toolbar stacks onto a second row (see the grid below) and
          // a hard height would clip it.
          minHeight: '56px',
          boxSizing: 'border-box',
          flexShrink: 0,
          backgroundColor: theme.palette.background.level1,
        })}
      >
        <Box
          sx={{
            // The controls sit beside the selector while their widest button group fits there, else
            // on a row of their own below it (always on phones, where the icon buttons would overflow).
            display: 'flex',
            flexWrap: 'wrap',
            gap: '1rem',
            width: '100%',
            // Lets the button groups below cap their width at 100cqi.
            containerType: 'inline-size',
          }}
        >
          <Box sx={{ flex: isMobile ? '1 1 100%' : '1 1 160px' }}>
            <Select
              className="knowledge-viewer-select"
              size="sm"
              sx={(theme: Theme) => ({ flexGrow: 1, width: '100%' })}
              indicator={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: '6px', pointerEvents: 'none' }}>
                  {knowledgeItems.length > 1 && (
                    <Box component="span" fontSize={'80%'} sx={{ opacity: '0.5', whiteSpace: 'nowrap' }}>
                      {knowledgeItems.length} files
                    </Box>
                  )}
                  <ExpandMore />
                </Box>
              }
              value={selectedTabIndex}
              onChange={handleTabChange}
            >
              {knowledgeItems.map((file, index) => (
                <Option key={index} value={index} label={file.title}>
                  {file.title}
                </Option>
              ))}
            </Select>
          </Box>

          <Grid
            sx={(theme: Theme) => ({
              // The huge grow hands the free space to the controls first, up to max-content; the
              // selector takes what is left. The min-content floor (globals.css sets `min-width: 0`)
              // is the widest button group, so the row wraps instead of squeezing a group.
              flex: '1000000 1 0px',
              minWidth: 'min-content',
              maxWidth: 'max-content',
              ml: isMobile ? 0 : 'auto',
              display: 'flex',
              flexWrap: 'wrap',
              rowGap: '8px',
              gap: '8px',
              justifyContent: isMobile ? 'flex-start' : 'flex-end',
              // A group never shrinks below its buttons (the Tooltip spans would collapse and stack
              // them on top of each other); one wider than the whole toolbar wraps its own buttons.
              '& > .MuiButtonGroup-root': {
                flexWrap: 'wrap',
                width: 'max-content',
                maxWidth: '100cqi',
              },
              '& .MuiSvgIcon-root, .lucide-picture-in-picture, .lucide-x': {
                height: '16px',
                width: '16px',
              },
              '& .MuiIconButton-root:hover': {
                backgroundColor: theme.palette.neutral.softHoverBg,
              },
            })}
          >
            <Tooltip title={showLineNumbers ? 'Hide Line Numbers' : 'Show Line Numbers'} disableInteractive>
              <IconButton
                size="sm"
                variant="solid"
                sx={(theme: Theme) => ({
                  borderColor: theme.palette.divider,
                  ...(showLineNumbers && {
                    backgroundColor: theme.palette.primary.softActiveBg,
                  }),
                })}
                onClick={() => setKnowledgeViewer({ showLineNumbers: !showLineNumbers })}
                data-testid="toggle-line-numbers"
              >
                <FormatListNumbered sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>

            {showLayoutControls && (
              <ButtonGroup className="knowledge-viewer-layout-controls" size="sm" variant="solid">
                <Tooltip title="Vertical" disableInteractive>
                  <IconButton
                    size="sm"
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                      ...(layout === 'vertical' && {
                        backgroundColor: theme.palette.primary.softActiveBg,
                      }),
                    })}
                    onClick={() => setSessionLayout({ layout: layout === 'vertical' ? 'hide' : 'vertical' })}
                  >
                    <Splitscreen sx={{ rotate: '90deg' }} />
                  </IconButton>
                </Tooltip>
                <Tooltip title="Horizontal" disableInteractive>
                  <IconButton
                    size="sm"
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                      ...(layout === 'horizontal' && {
                        backgroundColor: theme.palette.primary.softActiveBg,
                      }),
                    })}
                    onClick={() => setSessionLayout({ layout: layout === 'horizontal' ? 'hide' : 'horizontal' })}
                  >
                    <Splitscreen />
                  </IconButton>
                </Tooltip>

                <Tooltip title="Picture in Picture" disableInteractive>
                  <IconButton
                    size="sm"
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                      ...(layout === 'pip' && {
                        backgroundColor: theme.palette.primary.softActiveBg,
                      }),
                    })}
                    onClick={() => setSessionLayout({ layout: layout === 'pip' ? 'hide' : 'pip' })}
                  >
                    <PictureInPictureIcon sx={{ fontSize: 16 }} />
                  </IconButton>
                </Tooltip>

                <Tooltip title="Floating Chat" disableInteractive>
                  <IconButton
                    size="sm"
                    data-testid="floating-chat-layout-btn"
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                      ...(layout === 'floatingChat' && {
                        backgroundColor: theme.palette.primary.softActiveBg,
                      }),
                    })}
                    onClick={() => setSessionLayout({ layout: layout === 'floatingChat' ? 'hide' : 'floatingChat' })}
                  >
                    <OpenInNewIcon sx={{ fontSize: 16 }} />
                  </IconButton>
                </Tooltip>

                <Tooltip title="Hide AI" disableInteractive>
                  <IconButton
                    size="sm"
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                      ...(layout === 'noAI' && {
                        backgroundColor: theme.palette.primary.softActiveBg,
                      }),
                    })}
                    onClick={() => setSessionLayout({ layout: layout === 'noAI' ? 'hide' : 'noAI' })}
                  >
                    <ExtensionOff />
                  </IconButton>
                </Tooltip>
              </ButtonGroup>
            )}

            <ButtonGroup className="knowledge-viewer-action-buttons" size="sm" variant="solid" sx={{ ml: 1 }}>
              {knowledgeItems[selectedTabIndex]?.type === 'file' &&
                !isListingOnly(knowledgeItems[selectedTabIndex].content) && (
                  <Tooltip title={buttonTooltipTitle(knowledgeItems[selectedTabIndex])} disableInteractive>
                    <span>
                      <IconButton
                        size="sm"
                        onClick={() => setIsEditDialogOpen(true)}
                        sx={(theme: Theme) => ({
                          borderColor: theme.palette.divider,
                        })}
                        disabled={
                          !isAiEditableFile(knowledgeItems[selectedTabIndex]) ||
                          !isWithinSizeLimit(knowledgeItems[selectedTabIndex])
                        }
                        data-testid="knowledgeviewer-ai-edit-btn"
                        aria-label="Edit with AI"
                      >
                        <EditOutlinedIcon />
                      </IconButton>
                    </span>
                  </Tooltip>
                )}
              {canUseAdminTools && !exportActionsDisabled && (
                <Tooltip title="Publish" disableInteractive>
                  <IconButton
                    size="sm"
                    onClick={handlePublishClick}
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                    })}
                    data-testid="knowledgeviewer-publish-btn"
                  >
                    <SendIcon sx={{ fontSize: 16 }} />
                  </IconButton>
                </Tooltip>
              )}
              <Tooltip
                title={
                  knowledgeItems[selectedTabIndex]?.type === 'questmaster'
                    ? 'Nothing to copy'
                    : hasCopied
                      ? 'Copied!'
                      : 'Copy Content'
                }
                disableInteractive
              >
                <span>
                  <IconButton
                    size="sm"
                    onClick={handleCopy}
                    disabled={knowledgeItems[selectedTabIndex]?.type === 'questmaster'}
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                      ...(hasCopied && {
                        backgroundColor: theme.palette.success.softActiveBg,
                        '&:hover': {
                          backgroundColor: theme.palette.success.softActiveBg,
                        },
                      }),
                    })}
                    data-testid="knowledgeviewer-copy-btn"
                    aria-label="Copy content"
                  >
                    {hasCopied ? <CheckIcon sx={{ fontSize: 16 }} /> : <ContentCopyIcon sx={{ fontSize: 16 }} />}
                  </IconButton>
                </span>
              </Tooltip>
              {isMarkdownFile(knowledgeItems[selectedTabIndex]) ? (
                <DownloadMenu
                  content={loadedMarkdown?.content ?? ''}
                  disabled={!loadedMarkdown}
                  fileName={
                    knowledgeItems[selectedTabIndex].type === 'file'
                      ? knowledgeItems[selectedTabIndex].content.fileName
                      : ''
                  }
                  onClose={() => {}}
                />
              ) : (
                <Tooltip
                  title={
                    isPreparingDownload
                      ? 'Preparing download...'
                      : knowledgeItems[selectedTabIndex]?.type === 'questmaster'
                        ? 'Nothing to download'
                        : 'Download Content'
                  }
                  disableInteractive
                >
                  <IconButton
                    size="sm"
                    onClick={handleDownload}
                    disabled={isPreparingDownload || knowledgeItems[selectedTabIndex]?.type === 'questmaster'}
                    sx={(theme: Theme) => ({
                      borderColor: theme.palette.divider,
                    })}
                    data-testid="knowledgeviewer-download-btn"
                  >
                    {isPreparingDownload ? (
                      <CircularProgress size="sm" sx={{ '--CircularProgress-size': '16px' }} />
                    ) : (
                      <FileDownloadOutlinedIcon sx={{ fontSize: 16 }} />
                    )}
                  </IconButton>
                </Tooltip>
              )}
            </ButtonGroup>

            {!exportActionsDisabled &&
              knowledgeItems[selectedTabIndex]?.type !== 'file' &&
              knowledgeItems[selectedTabIndex]?.type !== 'questmaster' && (
                <Button
                  size="sm"
                  variant="solid"
                  startDecorator={<ShareIcon sx={{ fontSize: 16 }} />}
                  onClick={handleShareArtifact}
                  data-testid="artifact-viewer-share"
                  sx={{
                    backgroundColor: brand[800],
                    color: '#fff',
                    fontWeight: 600,
                    // Colour alone on hover, matching the card's Share button.
                    transition: 'background-color 0.15s ease',
                    '&:hover': {
                      backgroundColor: brand[900],
                    },
                  }}
                >
                  Share
                </Button>
              )}
            {artifactShareModal}

            <Tooltip title="Close Knowledge Preview" disableInteractive>
              <IconButton size="sm" variant={'soft'} onClick={() => setSessionLayout({ layout: 'hide' })}>
                <CloseIcon sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          </Grid>
        </Box>
      </Box>

      <Box
        ref={contentRef}
        tabIndex={-1}
        className="knowledge-viewer-content"
        sx={{ flexGrow: 1, overflow: 'auto', p: 2, height: '100%' }}
      >
        <Tabs value={selectedTabIndex} sx={{ height: '100%' }}>
          {knowledgeItems.map((item, index) => (
            <TabPanel
              key={`${item.id}-${item.timestamp}`}
              value={index}
              sx={{
                display: selectedTabIndex === index ? 'block' : 'none',
                height: '100%',
                p: 0,
                '& > div': {
                  // Target immediate child div
                  height: '100%',
                  flex: 1,
                },
              }}
            >
              <Box
                sx={(theme: Theme) => ({
                  backgroundColor: 'background.level2',
                  borderRadius: '4px',
                  height: '100%',
                  flex: 1,
                  display: 'flex',
                  flexDirection: 'column',
                })}
              >
                <KnowledgeContent
                  item={item}
                  isLoading={isLoading}
                  currentSession={currentSession}
                  refreshKey={fileRefreshKey}
                  showLineNumbers={showLineNumbers}
                  onLoadedFileText={selectedTabIndex === index ? setLoadedFileText : undefined}
                />
              </Box>
            </TabPanel>
          ))}
        </Tabs>
      </Box>

      <ArtifactSharePrompt
        artifact={
          !exportActionsDisabled && (currentItem?.type === 'html' || currentItem?.type === 'react')
            ? { id: currentItem.id, version: currentItem.content.version, title: currentItem.content.title }
            : null
        }
        returnFocusRef={contentRef}
      />

      {/* Edit File Dialog */}
      {knowledgeItems[selectedTabIndex]?.type === 'file' && (
        <EditFileDialog
          open={isEditDialogOpen}
          onClose={() => setIsEditDialogOpen(false)}
          file={knowledgeItems[selectedTabIndex].content}
          onSubmit={handleEditSubmit}
        />
      )}

      {/* Diff Preview Dialog */}
      {editPreview && (
        <DiffPreview
          open={isDiffPreviewOpen}
          onClose={() => setIsDiffPreviewOpen(false)}
          fileName={editPreview.item.content.fileName}
          original={editPreview.result.original}
          modified={editPreview.result.modified}
          diff={editPreview.result.diff}
          onApply={handleApplyEdit}
          onReject={handleRejectEdit}
        />
      )}

      {/* Blog Preview Modal */}
      <ContentPreviewModal
        open={showBlogPreviewModal}
        onClose={() => setShowBlogPreviewModal(false)}
        initialTitle={blogPreviewTitle}
        initialContent={blogPreviewContent}
        initialSummary={blogPreviewSummary}
        initialTags={blogPreviewTags}
      />
    </Stack>
  );
};

// Separate component for rendering different content types
const KnowledgeContent: React.FC<{
  item: KnowledgeItem;
  isLoading: boolean;
  currentSession: ISessionDocument | null;
  refreshKey?: number;
  showLineNumbers?: boolean;
  onLoadedFileText?: (text: string | undefined) => void;
}> = ({ item, isLoading, currentSession, refreshKey, showLineNumbers = false, onLoadedFileText }) => {
  // Saving persists the artifact to the library and can promote it to a tool, so it is an export.
  const exportActionsDisabled = useSessionExportActionsDisabled();
  // Lazy loading state for large code blocks
  const [isCodeContentReady, setIsCodeContentReady] = React.useState(true);
  // Lazy loading effect for large code blocks to prevent UI freeze
  React.useEffect(() => {
    if (item.type !== 'code') {
      setIsCodeContentReady(true);
      return;
    }

    const codeData = item.content as CodeArtifactData;
    const isLargeCodeBlock = codeData.lineCount > 300 || codeData.code.length > 30000;

    if (!isLargeCodeBlock) {
      setIsCodeContentReady(true);
      return;
    }

    // For large code blocks, defer rendering
    setIsCodeContentReady(false);
    const callback = () => {
      setIsCodeContentReady(true);
    };

    if ('requestIdleCallback' in window) {
      const handle = window.requestIdleCallback(callback, { timeout: 1000 });
      return () => window.cancelIdleCallback(handle);
    } else {
      const handle = setTimeout(callback, 100);
      return () => clearTimeout(handle);
    }
  }, [item]);

  const queryClient = useQueryClient();
  const handleSaveReactArtifact = useCallback(
    async (updatedContent: string) => {
      if (!item || item.type !== 'react') {
        return;
      }

      const currentArtifact = item.content;

      // Optimistic update
      const updatedArtifact = {
        ...currentArtifact,
        content: updatedContent,
        updatedAt: new Date(),
        version: currentArtifact.version || 1,
      };

      saveOpenArtifactContent(item.id, updatedArtifact);

      try {
        const updatePayload = {
          title: currentArtifact.title,
          content: updatedContent,
          metadata: currentArtifact.metadata,
          // Only create a new version if content actually changed
          createNewVersion: updatedContent !== currentArtifact.content,
        };

        const response = await api.put(`/api/artifacts/${currentArtifact.id}`, updatePayload);
        // Into the open tab too, so a viewer that remounts after the save opens on that version.
        saveOpenArtifactContent(item.id, { ...updatedArtifact, version: savedVersionOf(response, updatedArtifact) });

        toast.success('React component saved successfully!');

        // Invalidate version queries to refresh the dropdown
        queryClient.invalidateQueries({ queryKey: ['artifactVersions', currentArtifact.id] });
        queryClient.invalidateQueries({ queryKey: ['artifact', currentArtifact.id] });

        // Return the updated artifact data so the ReactArtifactViewer can update its version
        return response.data;
      } catch (updateError: any) {
        // Check for duplicate key error (artifact already exists)
        if (updateError?.response?.data?.error?.includes('duplicate key error')) {
          toast.success('Artifact already saved');
          return;
        }

        // If artifact doesn't exist (404), create it first
        if (updateError?.response?.status === 404 || updateError?.name === 'NotFoundError') {
          const savedId = await findArtifactSaveTarget(currentArtifact.id, 'react', currentSession?.id);
          if (savedId) {
            // Always a new version: the row may have moved on from what this panel loaded.
            const response = await api.put(`/api/artifacts/${savedId}`, {
              title: currentArtifact.title,
              content: updatedContent,
              metadata: currentArtifact.metadata,
              createNewVersion: true,
            });
            saveOpenArtifactContent(
              item.id,
              { ...updatedArtifact, id: savedId, version: savedVersionOf(response, updatedArtifact) },
              savedId
            );
            toast.success('React component saved successfully!');
            queryClient.invalidateQueries({ queryKey: ['artifactVersions', savedId] });
            queryClient.invalidateQueries({ queryKey: ['artifact', savedId] });
            return response.data;
          }

          // Create the artifact in Quest 4 system with the original ID
          const createPayload = {
            id: currentArtifact.id, // Use the AI-generated ID directly
            type: 'react' as const,
            title: currentArtifact.title || 'React Component',
            description: 'Migrated React component from legacy system',
            content: updatedContent,
            visibility: 'private' as const,
            tags: [],
            sessionId: currentSession?.id, // Link artifact to current session
            version: 1, // Always start new artifacts at version 1
            metadata: {
              dependencies: currentArtifact.metadata?.dependencies || [],
              hasDefaultExport: currentArtifact.metadata?.hasDefaultExport ?? true,
              errorBoundary: currentArtifact.metadata?.errorBoundary ?? true,
              // Preserve legacy ID for reference
              legacyId: currentArtifact.id,
            },
          };

          const createResponse = await api.post('/api/artifacts', createPayload);

          // Switch the reference to the new Quest 4 ID.
          const newArtifactId = createResponse.data.artifact.id;

          const updatedArtifactWithNewId = {
            ...updatedArtifact,
            id: newArtifactId,
            version: 1,
          };

          saveOpenArtifactContent(item.id, updatedArtifactWithNewId, newArtifactId);

          if (currentSession) {
            try {
              await api.put(`/api/sessions/${currentSession.id}`, {
                artifactIds: [...(currentSession.artifactIds || []), newArtifactId],
              });
            } catch (error) {
              console.error('Failed to update session with new artifact ID:', error);
              // Continue anyway - the artifact is saved with sessionId
            }
          }

          toast.success('React component migrated and saved to Quest 4 system!');

          // Invalidate version queries to refresh the dropdown
          queryClient.invalidateQueries({ queryKey: ['artifactVersions', newArtifactId] });
          queryClient.invalidateQueries({ queryKey: ['artifact', newArtifactId] });

          // Return the created artifact data so the ReactArtifactViewer can update its version
          return createResponse.data;

          // Return here to prevent further processing with the old ID.
          return;
        } else {
          throw updateError;
        }
      }
    },
    [item, currentSession, queryClient]
  );

  const handleSavePythonArtifact = useCallback(
    async (updatedContent: string) => {
      if (!item || item.type !== 'python') {
        return;
      }

      const currentArtifact = item.content;

      // Optimistic update
      const updatedArtifact = {
        ...currentArtifact,
        content: updatedContent,
        updatedAt: new Date(),
        version: currentArtifact.version || 1,
      };

      saveOpenArtifactContent(item.id, updatedArtifact);

      try {
        const updatePayload = {
          title: currentArtifact.title,
          content: updatedContent,
          metadata: currentArtifact.metadata,
          createNewVersion: updatedContent !== currentArtifact.content,
        };

        const response = await api.put(`/api/artifacts/${currentArtifact.id}`, updatePayload);

        toast.success('Python script saved successfully!');

        queryClient.invalidateQueries({ queryKey: ['artifactVersions', currentArtifact.id] });
        queryClient.invalidateQueries({ queryKey: ['artifact', currentArtifact.id] });

        return response.data;
      } catch (updateError: any) {
        if (updateError?.response?.data?.error?.includes('duplicate key error')) {
          toast.success('Artifact already saved');
          return;
        }

        if (updateError?.response?.status === 404 || updateError?.name === 'NotFoundError') {
          const createPayload = {
            id: currentArtifact.id,
            type: 'python' as const,
            title: currentArtifact.title || 'Python Script',
            description: 'Python script artifact',
            content: updatedContent,
            visibility: 'private' as const,
            tags: [],
            sessionId: currentSession?.id,
            version: 1,
            metadata: {
              packages: currentArtifact.metadata?.packages || [],
              hasOutput: currentArtifact.metadata?.hasOutput ?? false,
              legacyId: currentArtifact.id,
            },
          };

          const createResponse = await api.post('/api/artifacts', createPayload);
          const newArtifactId = createResponse.data.artifact.id;

          const updatedArtifactWithNewId = {
            ...updatedArtifact,
            id: newArtifactId,
            version: 1,
          };

          saveOpenArtifactContent(item.id, updatedArtifactWithNewId, newArtifactId);

          if (currentSession) {
            try {
              await api.put(`/api/sessions/${currentSession.id}`, {
                artifactIds: [...(currentSession.artifactIds || []), newArtifactId],
              });
            } catch (error) {
              console.error('Failed to update session with new artifact ID:', error);
            }
          }

          toast.success('Python script saved!');

          queryClient.invalidateQueries({ queryKey: ['artifactVersions', newArtifactId] });
          queryClient.invalidateQueries({ queryKey: ['artifact', newArtifactId] });

          return createResponse.data;
        } else {
          throw updateError;
        }
      }
    },
    [item, currentSession, queryClient]
  );

  switch (item.type) {
    case 'file':
      // Use cache-busting when refreshKey > 0 (indicating a file was just edited)
      return (
        <FileContent
          file={item.content}
          signedUrl={item.content.fileUrl}
          fetching={isLoading}
          bustCache={refreshKey !== undefined && refreshKey > 0}
          showLineNumbers={showLineNumbers}
          onLoadedFileText={onLoadedFileText}
          key={refreshKey}
        />
      );
    case 'questmaster':
      return <LegacyQuestMasterNote />;
    case 'code': {
      const codeData = item.content;

      // Show loading state for large code blocks
      if (!isCodeContentReady) {
        return (
          <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
            <Stack spacing={2} alignItems="center">
              <CircularProgress size="sm" />
              <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
                Loading large code block ({codeData.lineCount} lines)...
              </Typography>
            </Stack>
          </Box>
        );
      }

      return (
        <Box sx={{ width: '100%', height: '100%', overflow: 'auto' }}>
          <HighlightedCode
            code={codeData.code}
            language={codeData.language || 'typescript'}
            showLineNumbers={showLineNumbers}
            customStyle={{ minHeight: '100%' }}
          />
        </Box>
      );
    }
    case 'mermaid': {
      const mermaidData = item.content;
      return (
        <Box
          sx={{ width: '100%', height: '100%', display: 'flex', justifyContent: 'center', alignItems: 'center', p: 2 }}
        >
          <MermaidChart chartDefinition={mermaidData.content} />
        </Box>
      );
    }
    case 'recharts': {
      const rechartsData = item.content;
      return (
        <Box
          sx={{
            width: '100%',
            height: '100%',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            p: 2,
            overflow: 'auto',
          }}
        >
          <RechartsRenderer
            config={rechartsData.content}
            title={rechartsData.title}
            description={rechartsData.metadata?.description}
            forceMode="artifact"
          />
        </Box>
      );
    }
    case 'chess': {
      const chessArtifact = item.content as ChessArtifact;
      const defaultFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
      let fenStr: string;
      let parsedChessData: Record<string, unknown> = {};
      try {
        // Parse artifact content as JSON first (contains fen + full chess state)
        const content = chessArtifact.content;
        const parsed = typeof content === 'string' ? JSON.parse(content) : content;
        if (parsed && typeof parsed === 'object' && ('fen' in parsed || 'resultingFen' in parsed)) {
          fenStr = (parsed.fen || parsed.resultingFen || defaultFen) as string;
          parsedChessData = parsed;
        } else {
          throw new Error('Parsed chess content lacks FEN fields');
        }
      } catch {
        // Fall back to metadata.fen or raw content string
        const rawFen = chessArtifact.metadata?.fen ?? chessArtifact.content;
        fenStr = typeof rawFen === 'string' && rawFen.includes('/') ? rawFen : defaultFen;
      }
      const sessionId = currentSession?.id || '';
      return (
        <Box
          sx={{
            width: '100%',
            height: '100%',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            p: 2,
          }}
        >
          {sessionId ? (
            <InteractiveChessBoard
              chessData={{
                fen: fenStr,
                turn: (chessArtifact.metadata?.turn || parsedChessData.turn) as 'w' | 'b' | undefined,
                lastMove: chessArtifact.metadata?.lastMove as { from: string; to: string } | undefined,
                isCheck: (chessArtifact.metadata?.isCheck || parsedChessData.isCheck) as boolean | undefined,
                isCheckmate: (chessArtifact.metadata?.isCheckmate || parsedChessData.isCheckmate) as
                  boolean | undefined,
                isDraw: (chessArtifact.metadata?.isDraw || parsedChessData.isDraw) as boolean | undefined,
                isGameOver: (chessArtifact.metadata?.isGameOver || parsedChessData.isGameOver) as boolean | undefined,
                moveNumber: (chessArtifact.metadata?.moveNumber || parsedChessData.moveNumber) as number | undefined,
              }}
              sessionId={sessionId}
              size={480}
            />
          ) : (
            <ChessBoard fen={fenStr} size={480} />
          )}
        </Box>
      );
    }
    case 'react': {
      const reactData = item.content;
      return (
        <Box sx={{ width: '100%', height: '100%' }}>
          <ReactArtifactViewer
            artifact={reactData}
            group={item.reactGroup}
            onSave={exportActionsDisabled ? undefined : handleSaveReactArtifact}
          />
        </Box>
      );
    }
    case 'html': {
      const htmlData = item.content;
      return (
        <Box sx={{ width: '100%', height: '100%' }}>
          <HtmlArtifactViewer artifact={htmlData} />
        </Box>
      );
    }
    case 'svg': {
      const svgData = item.content;
      return (
        <Box sx={{ width: '100%', height: '100%' }}>
          <SvgArtifactViewer artifact={svgData} />
        </Box>
      );
    }
    case 'lattice': {
      const latticeData = item.content;
      return (
        <Box sx={{ width: '100%', height: '100%' }}>
          <LatticeViewer artifact={latticeData} />
        </Box>
      );
    }
    case 'python': {
      const pythonData = item.content;
      return (
        <ErrorBoundary
          fallback={
            <Box
              sx={{
                width: '100%',
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                p: 3,
                bgcolor: 'background.level1',
              }}
            >
              <Typography level="title-md" color="danger" sx={{ mb: 1 }}>
                Python Viewer Error
              </Typography>
              <Typography level="body-sm" color="neutral">
                The Python viewer encountered an error. Try refreshing the page.
              </Typography>
            </Box>
          }
        >
          <Box sx={{ width: '100%', height: '100%' }}>
            <PythonArtifactViewer
              artifact={pythonData}
              onSave={exportActionsDisabled ? undefined : handleSavePythonArtifact}
            />
          </Box>
        </ErrorBoundary>
      );
    }
    default:
      return <Typography>Unsupported content type</Typography>;
  }
};

/**
 * Exported for tests, like the pane-latch helpers above: this is the surface a citation chip
 * actually opens, and its Mermaid branch returns before the MarkdownViewer handoff - so the branch
 * needs to be reachable on its own rather than only through the whole viewer's provider chain.
 */
export const FileContent = ({
  file,
  signedUrl: initialSignedUrl,
  fetching,
  bustCache = false,
  showLineNumbers = false,
  onLoadedFileText,
}: {
  file: IFabFileDocument;
  signedUrl?: string;
  fetching: boolean;
  bustCache?: boolean;
  showLineNumbers?: boolean;
  onLoadedFileText?: (text: string | undefined) => void;
}) => {
  const { fileUrl: signedUrl, waiting: waitingForUrl } = useFileUrlWhenReady(file, initialSignedUrl);
  const { id, mimeType, fileUrlExpireAt } = file;
  const listingOnly = isListingOnly(file);
  const textRequest = useMemo(
    () => ({ id, mimeType, fileUrlExpireAt, signedUrl, bustCache, listingOnly }),
    [id, mimeType, fileUrlExpireAt, signedUrl, bustCache, listingOnly]
  );
  const [textResult, setTextResult] = useState<{ request: typeof textRequest; text?: string }>();
  const currentResult = textResult?.request === textRequest ? textResult : undefined;
  const loadedText = currentResult?.text;
  const content = loadedText ?? '';

  useLayoutEffect(() => {
    if (!onLoadedFileText || fetching || waitingForUrl || loadedText === undefined) return;
    onLoadedFileText(loadedText);
    return () => onLoadedFileText(undefined);
  }, [onLoadedFileText, fetching, waitingForUrl, loadedText]);
  // The passage a citation click asked us to mark (#3038), narrowed to THIS file. The anchor is a
  // single store slot shared by every open tab, so without the id guard a citation into one
  // document would mark whatever text happens to collide in the others.
  const citedAnchor = useSessionLayout(s => s.citedPassage);
  const citedPassage = citedPassageForFile(citedAnchor, file?.id);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const { id, mimeType, fileUrlExpireAt, signedUrl, bustCache, listingOnly } = textRequest;
    const fetchContent = async () => {
      if (!mimeType) return;

      // These viewers load their own bytes. For text, wait for the URL hook so a separate
      // metadata request cannot keep the viewer loading after the polling window ends.
      if (
        !signedUrl ||
        mimeType === SupportedFabFileMimeTypes.PDF ||
        mimeType === SupportedFabFileMimeTypes.DOCX ||
        mimeType === SupportedFabFileMimeTypes.XLS ||
        mimeType === SupportedFabFileMimeTypes.XLSX ||
        isMediaOnlyMimeType(mimeType)
      ) {
        setTextResult({ request: textRequest });
        return;
      }

      try {
        const expiresSoon = fileUrlExpireAt && new Date(fileUrlExpireAt).getTime() - Date.now() < 5 * 60 * 1000;
        const currentUrl = expiresSoon && !listingOnly ? (await getFabFileByIdFromServer(id)).fileUrl : signedUrl;
        if (signal.aborted) return;
        const fetchedContent = await readFabFileText({
          id,
          fileUrl: currentUrl,
          mimeType,
          bustCache,
          signal,
          listingOnly,
        });
        if (!signal.aborted) setTextResult({ request: textRequest, text: fetchedContent });
      } catch (error) {
        if (signal.aborted) return;
        console.error('Error fetching file content:', error);
        setTextResult({ request: textRequest });
      }
    };

    fetchContent();
    return () => controller.abort();
  }, [textRequest]);

  // The player re-signs its own URL, so it does not wait for the file's link below.
  if (file && !fetching && isMediaOnlyMimeType(file.mimeType)) {
    return (
      <Stack spacing={2} sx={{ p: 2, height: '100%', overflow: 'auto' }}>
        <MediaPlayer file={{ ...file, fileUrl: signedUrl }} />
        <GenerationDetails file={file} />
      </Stack>
    );
  }

  if (!file || fetching || !currentResult || waitingForUrl) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
        <CircularProgress />
      </Box>
    );
  }

  switch (file.mimeType) {
    case SupportedFabFileMimeTypes.JPG:
    case SupportedFabFileMimeTypes.PNG:
    case SupportedFabFileMimeTypes.WEBP:
    case SupportedFabFileMimeTypes.GIF:
    case SupportedFabFileMimeTypes.SVG:
      if (!signedUrl) {
        return (
          <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
            <Typography level="h1" color="danger">
              Missing Image URL
            </Typography>
            <Typography level="h2">Image content not available</Typography>
            <Stack direction="row" spacing={2}>
              <Typography level="h3" color="neutral">
                File Name:
              </Typography>
              <Typography level="h3">{file.fileName}</Typography>
            </Stack>
            <Stack direction="row" spacing={2}>
              <Typography level="h3" color="neutral">
                ID:
              </Typography>
              <Typography level="h3">{file.id}</Typography>
            </Stack>
          </Stack>
        );
      }
      return (
        <Box sx={(theme: Theme) => ({ width: '100%', height: '100%', p: 2 })}>
          <AspectRatio
            variant="outlined"
            ratio="16/9"
            objectFit="contain"
            sx={(theme: Theme) => ({
              width: '100%',
              borderRadius: 'sm',
              bgcolor: 'background.level1',
            })}
          >
            <img
              src={signedUrl}
              alt={file.fileName}
              loading="lazy"
              style={{
                objectFit: 'contain',
              }}
            />
          </AspectRatio>
        </Box>
      );
    case SupportedFabFileMimeTypes.PDF:
      if (!signedUrl) {
        return (
          <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
            <Typography level="h1" color="danger">
              Missing S3 URL
            </Typography>
            <Typography level="h2">PDF content not available</Typography>
            <Stack direction="row" spacing={2}>
              <Typography level="h3" color="neutral">
                File Name:
              </Typography>
              <Typography level="h3">{file.fileName}</Typography>
            </Stack>
            <Stack direction="row" spacing={2}>
              <Typography level="h3" color="neutral">
                ID:
              </Typography>
              <Typography level="h3">{file.id}</Typography>
            </Stack>
          </Stack>
        );
      }
      return (
        <Box
          sx={{
            display: 'flex',
            width: '100%',
            height: '100%',
            // Size only the PdfViewer root - its own flex-column layout (scroll area + info bar)
            // needs a bounded height from here to divide between them.
            '& > div': {
              width: '100%',
              height: '100%',
            },
          }}
        >
          <PdfViewer file={signedUrl} filename={file.fileName} />
        </Box>
      );
    case SupportedFabFileMimeTypes.CSV:
      return <CSVViewer content={content} />;
    case SupportedFabFileMimeTypes.JSON:
      return <JSONViewer content={content} />;
    case SupportedFabFileMimeTypes.TXT_PLAIN:
      if (!signedUrl)
        return (
          <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
            <Typography level="h1" color="danger">
              Missing Text Content
            </Typography>
            <Stack direction="row" spacing={2}>
              <Typography level="h3" color="neutral">
                File Name:
              </Typography>
              <Typography level="h3">{file.fileName}</Typography>
            </Stack>
            <Stack direction="row" spacing={2}>
              <Typography level="h3" color="neutral">
                ID:
              </Typography>
              <Typography level="h3">{file.id}</Typography>
            </Stack>
          </Stack>
        );

      return (
        <Stack
          display={'flex'}
          alignItems={'center'}
          sx={(theme: Theme) => ({
            backgroundColor: 'background.level2',
            borderRadius: '4px',
            height: '100%',
            overflow: 'auto',
          })}
        >
          <TextViewer content={content} />
        </Stack>
      );
    case SupportedFabFileMimeTypes.TXT_MARKDOWN:
    case SupportedFabFileMimeTypes.TXT_MD_LEGACY:
      if (content) {
        // Check if the content is a direct Mermaid diagram
        const isMermaidDiagram =
          /^graph\s/.test(content.trim()) ||
          /^sequenceDiagram\s/.test(content.trim()) ||
          /^classDiagram\s/.test(content.trim()) ||
          /^stateDiagram\s/.test(content.trim()) ||
          /^erDiagram\s/.test(content.trim()) ||
          /^gantt\s/.test(content.trim()) ||
          /^pie\s/.test(content.trim()) ||
          /^mindmap\s/.test(content.trim());

        // Check if the content is a Mermaid diagram wrapped in code blocks
        const mermaidBody = extractMermaidFence(content);

        if (isMermaidDiagram || mermaidBody !== null) {
          // This branch returns BEFORE the MarkdownViewer handoff below, and it is the surface a
          // citation chip actually opens (/opti?mode=datalake&article=<id>), so dropping the anchor
          // here would lose the passage on the main deep-link path. A diagram has no prose blocks
          // to mark, so it is shown as a callout rather than highlighted - same contract as
          // MarkdownViewer's own Mermaid early returns.
          return (
            <>
              {citedPassage && <UnmarkedCitedPassage passage={citedPassage} title="Cited passage" />}
              <MermaidChart chartDefinition={mermaidBody ?? content} />
            </>
          );
        }

        const wrappedContent = content.includes('```mermaid') ? `\`\`\`mermaid\n${content}\n\`\`\`` : content;

        return <MarkdownViewer content={wrappedContent} citedPassage={citedPassage} stripFrontmatter />;
      } else {
        return (
          <>
            <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
              <Typography level="h1" color="danger">
                Markdown Content not Available
              </Typography>
              <Stack direction="row" spacing={2}>
                <Typography level="h3" color="neutral">
                  File Name:
                </Typography>
                <Typography level="h3">{file.fileName}</Typography>
              </Stack>
              <Stack direction="row" spacing={2}>
                <Typography level="h3" color="neutral">
                  ID:
                </Typography>
                <Typography level="h3">{file.id}</Typography>
              </Stack>
            </Stack>
          </>
        );
      }
    case SupportedFabFileMimeTypes.DOCX:
      if (signedUrl) {
        return (
          <Box sx={{ paddingX: 2, overflow: 'auto' }}>
            <DocxViewer fileUrl={signedUrl as string} />
          </Box>
        );
      } else {
        return (
          <>
            <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
              <Typography level="h1">Error: DOCX content not available</Typography>
            </Stack>
          </>
        );
      }
    case SupportedFabFileMimeTypes.XLS:
    case SupportedFabFileMimeTypes.XLSX:
      if (signedUrl) {
        return <XLSXViewer fileUrl={signedUrl} />;
      } else {
        return (
          <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
            <Typography level="h1">Error: Excel content not available</Typography>
          </Stack>
        );
      }
    // Programming languages
    case SupportedFabFileMimeTypes.JS:
    case SupportedFabFileMimeTypes.JSX:
    case SupportedFabFileMimeTypes.TS:
    case SupportedFabFileMimeTypes.TSX:
    case SupportedFabFileMimeTypes.PY:
    case SupportedFabFileMimeTypes.JAVA:
    case SupportedFabFileMimeTypes.CPP:
    case SupportedFabFileMimeTypes.CS:
    case SupportedFabFileMimeTypes.PHP:
    case SupportedFabFileMimeTypes.RUBY:
    case SupportedFabFileMimeTypes.GO:
    case SupportedFabFileMimeTypes.SWIFT:
    case SupportedFabFileMimeTypes.KOTLIN:
    case SupportedFabFileMimeTypes.RUST:
    // Web technologies
    case SupportedFabFileMimeTypes.CSS:
    case SupportedFabFileMimeTypes.LESS:
    case SupportedFabFileMimeTypes.SASS:
    case SupportedFabFileMimeTypes.SCSS:
    // Data serialization
    case SupportedFabFileMimeTypes.YAML:
    case SupportedFabFileMimeTypes.TOML:
    // Shell scripts
    case SupportedFabFileMimeTypes.SH:
    case SupportedFabFileMimeTypes.BASH:
      if (!content) {
        return (
          <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
            <Stack spacing={2}>
              <Typography level="h4" color="danger">
                Unable to load file content
              </Typography>
              <Typography level="body-sm" color="neutral">
                File: {file.fileName}
              </Typography>
            </Stack>
          </Box>
        );
      }
      return (
        <Box sx={{ width: '100%', height: '100%', overflow: 'auto' }}>
          <HighlightedCode
            code={content}
            language={getLanguageFromFileName(file.fileName)}
            showLineNumbers={showLineNumbers}
            customStyle={{ minHeight: '100%' }}
          />
        </Box>
      );
    default:
      return (
        <Stack display={'flex'} justifyContent={'center'} alignItems={'center'}>
          <Typography level="h1">No file selected</Typography>
        </Stack>
      );
  }
};

export default KnowledgeViewer;
