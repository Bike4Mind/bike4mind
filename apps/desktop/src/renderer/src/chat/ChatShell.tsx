import type { BulkDeleteRequest } from './BulkDeleteDialog';
import {
  draftCanStartOnWeb,
  isLinkedChatBusy,
  isLinkedWebSession,
  LINKED_OFFLINE_REASON,
  localCopyExplanation,
} from '@shared/webLinkedChat';
import { projectByNotebook, webNotebookIdOf } from '@shared/webProjects';
import { ProjectBreadcrumb } from './ProjectsSidebar';
import { useWebProjects } from './useWebProjects';
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Snackbar from '@mui/joy/Snackbar';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import type { AttentionOpenEvent } from '@shared/attention';
import type { AuthState } from '@shared/auth';
import type { TownTarget } from '@shared/town';
import { DEFAULT_PROMPT_CACHE_TTL, type PromptCacheTtl } from '@bike4mind/common';
import type {
  ChatArtifact,
  ChatArtifactSummary,
  ChatArtifactView,
  ChatModelOption,
  ChatSessionMode,
  ChatSessionSummary,
} from '@shared/chat';
import type { StudioMediaKind } from '@shared/studio';
import { promptHistory } from '@shared/threadRewind';
import type { SkillMarketListingRef } from '@shared/skillMarket';
import type { SkillsScope } from '@shared/skills';
import {
  canSpawnDeeper,
  findModelOption,
  isLocalBackend,
  isLocalModel,
  modelSupportsTools,
  SESSION_TITLE_MAX_LENGTH,
} from '@shared/chat';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { useFeedbackStore } from '../feedback/feedbackStore';
import { ReportThisButton } from '../feedback/ReportThisButton';
import { hostChat } from '../host/hostChat';
import { WebUploadsContext } from './Attachments';
import { markWebUploadNoticeSeen, NO_WEB_UPLOADS } from './webUploadState';
import { offeredCommandNames } from './commands';
import { useHostSessionCapabilities, useSessionCapabilities } from '../host/sessionCapabilities';
import { summaryHostId } from '../host/sessionDirectory';
import { useSessionHost } from '../host/sessionHost';
import { useHostSendBlock } from '../host/useHostSendBlock';
import { useOnline } from './useOnline';
import { HostComposerChip } from './HostBadge';
import { sessionHostMemory } from '../host/sessionHostMemory';
import { servingHostIds, useHostEntries } from '../host/hostRegistry';
import { composerBlock, isLocalMode, noLocalModels } from './noLocalModels';
import { closingText, lastRanModelOf, plainText, snippetOf } from '@shared/agentOutcome';
import { effectiveContextLimit, occupiedTokens } from '@shared/contextLimit';
import { LOCAL_SERVER_ID } from '@shared/modelServers';
import type { ModelSettings } from '@shared/modelSettings';
import { alertableSessions, needsYouBadgeCount, rootSessionOf } from '@shared/needsYou';
import { activeTodos } from '@shared/todos';
import { artifactAttachment } from './artifactLibrary';
import { useMissionControlActions } from './missionControl/useMissionControlActions';
import { BlankChat, BlankChatGreeting } from './BlankChat';
import { BackgroundTaskChip, BackgroundTaskPanel } from './BackgroundTaskPanel';
import { readPanelFlag, spawnedSessions, writePanelFlag } from './backgroundTasks';
import type { PartEditTurn } from './ModelPane';
import { useModelBackgroundBuilds } from './model3d/useModelBackgroundBuilds';
import { useModelEngine } from './model3d/useModelEngine';
import { useSimulatorView } from './useSimulatorView';
import {
  BROWSER_PANE_SESSIONS_KEY,
  MODEL_PANE_SESSIONS_KEY,
  readPaneSessions,
  withPaneOpen,
  writePaneSessions,
} from './paneSessions';
import { ApprovalModePill } from './ApprovalModePill';
import { Composer } from './Composer';
import { LoopHeaderControls, useLoop } from './LoopBar';
import { CustomizeScreen, useCustomizeAttention, type CustomizeTab } from './CustomizePanel';
import { agentsBoard } from './rail/agentsBoard';
import { PlaceRail, type RailAccountContext } from './rail/PlaceRail';
import {
  isOptionalPlace,
  isSessionPlace,
  placeHasSidebar,
  readPlaceMemory,
  writePlaceMemory,
  type Place,
  type SessionPlace,
  type StudioArea,
} from './rail/places';
import { STUDIO_STARTING, useStudioSession } from './rail/studioSession';
import { usePlaceShortcuts } from './rail/shortcuts';
import { useOptionalPlaceAvailability } from './rail/useOptionalPlaceAvailability';
import { townArtifacts, townChats, townSessions, townTargetOf, townUser } from './town/townSessions';
import type { TownFocus } from './town/TownFrame';
import { useTownArtifacts } from './town/useTownArtifacts';
import { useTownMounted } from './town/useTownMounted';
import type { LibraryView } from './rail/LibraryPlace';
import { dismissFilesIntro, filesIntroVisible, initFilesIntro, recordFilesVisit } from './files/filesIntro';
import { useFileUploads } from './files/useFileUploads';
import { readSidebarWidth } from './sidebarWidth';
import type { ModelsInUse } from '../models/InstalledTab';
import type { ComposerFill } from './composerInput';
import { ComposerOllamaNotice } from '../models/OllamaNotRunning';
import { useModelServers } from '../models/useModelHub';
import { ConversationIcon, PanelRightIcon, ShareIcon, StatsIcon, TemporaryChatIcon } from './icons';
import { SessionOverflowMenu } from './SessionOverflowMenu';
import { useSessionCopy } from './useSessionCopy';
import { PresenterPendingNotice } from './PresenterPendingNotice';
import { OpenPaneButtons, PanesMenu, type PaneControl } from './PanesMenu';
import { artifactVersionIndex, sessionArtifacts, type SessionArtifact } from './sessionArtifacts';
import { openAt, resolveShown, returnFocus, type ArtifactPaneState } from './artifactPaneState';
import { onOpenProduction } from './studio/productions/productionNavigation';
import type { StudioController } from './studio/controller';
import { useStudioController } from './studio/useStudioController';
import { studioPaneLayout } from './studio/layout';
import { railFitsBesideThread, replyStatsToggleTitle, setReplyStatsRail, useReplyStatsPrefs } from './replyStatsPrefs';
import { MessageThread } from './MessageThread';
import { QueuedMessageList } from './QueuedMessageList';
import {
  chatShellRootSx,
  COLUMN_LAYOUT_TRANSITION,
  columnStackSx,
  contentColumnSx,
  SESSION_PANEL_SPACE_VAR,
} from './layout';
import { ModelPicker } from './ModelPicker';
import { useModelSwitches } from './modelSources';
import { modelSwitchCredits } from './modelSwitchCost';
import { ReasoningEffortPicker } from './ReasoningEffortPicker';
import { GenerationSettingsPicker } from './GenerationSettingsPicker';
import { PromptCacheTtlPicker } from './PromptCacheTtlPicker';
import { LocalContextPicker } from './LocalContextPicker';
import { TuneTray } from './TuneTray';
import { CacheExpiryNote } from './CacheExpiryNote';
import { ContextRing } from './ContextRing';
import { GrantedFolderChips, SessionChips } from './SessionChips';
import { SESSION_PANEL_ID, SessionPanel } from './SessionPanel';
import { SESSION_PANEL_SPACE, sessionPanelLayout, useElementWidth, useSessionPanelPrefs } from './sessionPanelState';
import { createPullRequestPrompt } from './changesBarModel';
import { useWorkspaceChanges } from './useWorkspaceChanges';
import { openInSessionBrowser } from './prLinks';
import { usePrSummaries, usePullRequest } from './usePullRequest';
import { SessionList, type SidebarWebProjects } from './SessionList';
import { ShareChatDialog } from './ShareChatDialog';
import { showsHeaderShare } from '@shared/chatShare';
import { isUntouchedImport, nestedSessionsOf, projectForGroup, projectKeyOf } from './grouping';
import { useImportedInline } from './importedInline';
import {
  isTerminalToggle,
  readTerminalOpenSessions,
  withTerminalOpen,
  writeTerminalOpenSessions,
} from './terminalPanelState';
import { TodoPanel } from './TodoPanel';
import { HeldRelayCard } from './HeldRelayCard';
import { SessionOpenerContext } from './SessionLink';
import { clampQuote, quotedMessage } from './quotedReply';
import { SpawnSuggestionTray } from './SpawnSuggestionTray';
import { ChildrenStrip } from './ChildrenStrip';
import { useSpawnLocation } from './spawnLocationSetting';
import { useHeldRelays } from './useHeldRelays';
import { TaskDecisionCards, decisionsFor, useTaskDecisions } from './TaskDecisionCards';
import { pendingDecisionOf } from '@shared/orchestration';
import { useSpawnSuggestions } from './useSpawnSuggestions';
import { TurnDot, turnState } from './TurnDot';
import { TurnStatus } from './TurnStatus';
import { UpgradeNoticeButton } from './UpgradeNoticeButton';
import { workspacePhrase } from './workspaceProgress';
import { CompactPill, type CompactPillAction } from './CompactPill';
import { canHoldWorktree, worktreeByDefault } from './worktreeDefault';
import { presentReply } from './codeStream';
import { seedOnArrival } from './firstRunSeed';
import { readLastSession, restoreGate, useLastSession } from './lastSession';
import { launchPlace, resolveLaunch, useFirstLaunchPlace, type LaunchRequest } from './rail/launchPlace';
import { newSessionInProject } from './newSessionInProject';
import { isSessionDraft, useSessionDraft } from './useSessionDraft';
import { roundsOf } from './replyRounds';
import { describeActivity, latestReply, writingProse, type ComposerUsage } from './statusLine';
import { useAccountCredits } from './useAccountCredits';
import { ImageMenuProvider } from './ImageContextMenu';
import { FilePathLinkProvider, type ShowFile } from './FilePathLink';
import type { TextFileView } from './FilePane';
import { toAttachmentInputs, useAttachmentDraft } from './useAttachments';
import { useBackgroundProcesses } from './useBackgroundProcesses';
import { useVideoJobs, VideoJobsContext } from './useVideoJobs';
import { ArtifactBrowserContext, ArtifactPaneContext, openArtifactInSessionBrowser } from './ArtifactCard';
import { WebLinkContext } from './WebResults';
import { useConversation, useModelCatalog, useSessionStatusFeed, useSessions, type SessionPlacement } from './useChat';
import { useWebChatModelCatalog } from './useWebChatModelCatalog';
import { useSidebarSections } from './useSidebarSections';
import { usePromptSuggestion } from './usePromptSuggestion';
import { useFileDrop } from './useFileDrop';
import { skillsSourceFor, useSkills } from './useSkills';
import { useSessionStartTiming } from './useSessionStartTiming';
import { SpawnFailureToast } from './SpawnFailureToast';
import { TemporaryChatToast } from './TemporaryChatToast';
import { useTemporaryChatLeave } from './useTemporaryChatLeave';
import { useCreationTools } from './useCreationTools';
import { OrchestratePill } from './orchestrator/OrchestratePill';
import { OrchestrateToggle } from './orchestrator/OrchestrateToggle';
import { ScenePicker, type PickableScene } from './orchestrator/ScenePicker';
import { markSessionViewed } from './markSessionViewed';
import { ambientHeld, isEditable, isPrintableKey, useAmbientSettle } from './orchestrator/ambient';
import { inSceneDialogue } from './orchestrator/scene/dialogue';
import type { AgentActions, InnkeeperDesk, StageAmbient } from './orchestrator/OrchestratorStage';
import type { OrchestratorSurface as OrchestratorSurfaceComponent } from './orchestrator/OrchestratorSurface';
import { agentsSurfaceAvailable as isAgentsSurfaceAvailable } from './orchestrator/agentsSurface';
import { archivedAgentsOf } from '@shared/spawnTree';
import {
  forgetSessionPrefs,
  readAmbientHintSeen,
  readIntroSeen,
  readLayout,
  readSurface,
  writeAmbientHintSeen,
  writeIntroSeen,
  writeLayout,
  writeSurface,
} from './orchestrator/orchestratorPrefs';
import { singlePaneLayout, type OrchestratorLayout } from './orchestrator/orchestratorLayout';
import { ORCHESTRATOR_VIEW_INFO, useSceneStageCopy } from './orchestrator/viewInfo';
import { latestQuestReport } from './orchestrator/finale';
import { agentStates, descendantIds } from './orchestrator/roster';
import { prefersReducedMotion } from './orchestrator/motion';
import { ThreadDock, type ThreadDockMode } from './orchestrator/ThreadDock';
import { useOrchestratorPrefs } from './orchestrator/useOrchestrator';
import { useFillWindow } from './orchestrator/useFillWindow';
import { useNeedsYouAlerts } from './orchestrator/useNeedsYouAlerts';
import { SidebarSyncHints } from './SyncHints';
import { useClaudeImport } from './ClaudeImportSettings';
import { useNewChatRequests } from '../appMenu/newChatRequests';
import type { ClaudeImportKind } from '@shared/claudeImport';
import { ipcErrorDetail } from './ipcErrorDetail';
import { AMBIENT_WASH, ambientGlow, EMPTY_STATE_ATTRIBUTE, useAmbientGlow } from '../ambientGlow';
import { lazyPanel } from './lazyPanel';

// Everything below is off screen in a blank chat, so it loads when first shown rather than with the shell.
const LocalCopyDialog = lazyPanel(() => import('./LocalCopyDialog').then(m => m.LocalCopyDialog));
const DeleteSessionDialog = lazyPanel(() => import('./DeleteSessionDialog').then(m => m.DeleteSessionDialog));
const MissionControl = lazyPanel(() => import('./missionControl/MissionControl').then(m => m.MissionControl));
const ModelsScreen = lazyPanel(() => import('../models/ModelsScreen').then(m => m.ModelsScreen));
const SkillMarketPanel = lazyPanel(() => import('./SkillMarketPanel').then(m => m.SkillMarketPanel));
const StudioMain = lazyPanel(() => import('./rail/StudioPlace').then(m => m.StudioMain));
const StudioProductions = lazyPanel(() =>
  import('./studio/productions/StudioProductions').then(m => m.StudioProductions)
);
const LibraryMain = lazyPanel(() => import('./rail/LibraryPlace').then(m => m.LibraryMain));
const LibrarySidebar = lazyPanel(() => import('./rail/LibraryPlace').then(m => m.LibrarySidebar));
const ArtifactsMain = lazyPanel(() => import('./rail/ArtifactsPlace').then(m => m.ArtifactsMain));
const AgentsPlace = lazyPanel(() => import('./rail/AgentsPlace').then(m => m.AgentsPlace));
const FilesPlace = lazyPanel(() => import('./files/FilesPlace').then(m => m.FilesPlace));
const BobMain = lazyPanel(() => import('./bob/BobPlace').then(m => m.BobMain));
const TownPlace = lazyPanel(() => import('./town/TownPlace').then(m => m.TownPlace));
const TerminalPanel = lazyPanel(() => import('./TerminalPanel').then(m => m.TerminalPanel));
const StudioPane = lazyPanel(() => import('./studio/StudioPane').then(m => m.StudioPane));
const SimulatorPane = lazyPanel(() => import('./SimulatorPane').then(m => m.SimulatorPane));
const FilePane = lazyPanel(() => import('./FilePane').then(m => m.FilePane));
const ArtifactPane = lazyPanel(() => import('./ArtifactPane').then(m => m.ArtifactPane));
const ModelPane = lazyPanel(() => import('./ModelPane').then(m => m.ModelPane));
const BrowserPane = lazyPanel(() => import('./BrowserPane').then(m => m.BrowserPane));

type OrchestratorSurfaceProps = Omit<ComponentProps<typeof OrchestratorSurfaceComponent>, 'renderView'>;

// The view registry pulls in every stage view, so it travels with the surface.
const OrchestratorSurface = lazyPanel(async () => {
  const [{ OrchestratorSurface: Surface }, { renderOrchestratorView }] = await Promise.all([
    import('./orchestrator/OrchestratorSurface'),
    import('./orchestrator/viewRegistry'),
  ]);
  function LoadedOrchestratorSurface(props: OrchestratorSurfaceProps) {
    return <Surface {...props} renderView={renderOrchestratorView} />;
  }
  return LoadedOrchestratorSurface;
});

const placeFallback = <Box sx={{ flex: 1, minWidth: 0 }} />;

/** How long the orchestrator's "Read the report" keeps the summary highlighted (ms). */
const REPORT_HIGHLIGHT_MS = 2400;

function reportReply(thread: HTMLElement | null, reportId: string): HTMLElement | undefined {
  const replies = thread?.querySelectorAll<HTMLElement>('[data-assistant-reply]') ?? [];
  return [...replies].find(reply => reply.dataset.messageId === reportId);
}

function SessionHeader({ title, onRename }: { title: string; onRename: (title: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);

  const commit = () => {
    setEditing(false);
    const next = draft.trim();
    if (next && next !== title) onRename(next);
    else setDraft(title);
  };

  if (editing) {
    return (
      <Input
        autoFocus
        size="sm"
        value={draft}
        onChange={event => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={event => {
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape') {
            event.preventDefault();
            setDraft(title);
            setEditing(false);
          }
        }}
        slotProps={{ input: { maxLength: SESSION_TITLE_MAX_LENGTH, 'data-testid': 'chat-rename-input' } }}
      />
    );
  }

  return (
    <Typography
      level="title-sm"
      noWrap
      onClick={() => {
        setDraft(title);
        setEditing(true);
      }}
      sx={{ cursor: 'text' }}
      data-testid="chat-session-title"
    >
      {title}
    </Typography>
  );
}

/**
 * What the main pane is showing. One value rather than a flag per screen, so the screens
 * cannot both be up and nothing has to remember to shut the other one.
 */
type ChatScreen = 'conversation' | 'mission-control' | 'customize' | 'skill-market' | 'models';

/**
 * The rail's account slot, given the turn dot and the screens this shell owns.
 *
 * A function rather than a node because the halves are owned in different places: this
 * component knows the turn state and its screens, and the slot knows the account and the
 * routes. Handing them down keeps both where they belong - see TurnDot.
 */
export type AccountStrip = (context: RailAccountContext) => ReactNode;

/** How long the first-run tavern intro plays before it is marked seen (ms). */
const ORCHESTRATOR_INTRO_MS = 1500;
/** The intro always plays in the Tavern alone, whatever layout the session is on. */
const INTRO_LAYOUT = singlePaneLayout('tavern');

/**
 * 'playing' while the first-run intro runs, then 'shown' until the user picks a view: the intro is
 * staged in the tavern, so that view is forced for the whole first entry without touching the pref.
 */
type IntroPhase = 'off' | 'playing' | 'shown';

/** Key of the Add folder alert for a failure before any chat existed. */
const NO_CHAT = '';

/** An Add folder failure, or the warning that came back from a share into a chat that was not open. */
interface AddFolderAlert {
  text: string;
  color: 'danger' | 'warning';
}

/** A danger alert: `lead`, plus the main-side reason with Electron's IPC wrapper stripped, when there is one. */
function failure(lead: string, error: unknown): AddFolderAlert {
  const detail = ipcErrorDetail(error);
  return { text: detail ? `${lead}: ${detail}` : lead, color: 'danger' };
}

function isFulfilledTrue(result: PromiseSettledResult<boolean> | undefined): boolean {
  return result?.status === 'fulfilled' && result.value;
}

export function ChatShell({
  auth,
  account,
  onOpenModelServers,
  onOpenImportSettings,
  updateNotice,
  studio: suppliedStudio,
  launch: launchRequest,
}: {
  auth?: AuthState | null;
  account?: AccountStrip;
  updateNotice?: ReactNode;
  onOpenModelServers?: () => void;
  /** Settings > Import, scrolled to one source; the sidebar's sync hints are shown only with it. */
  onOpenImportSettings?: (focus: ClaudeImportKind) => void;
  studio?: StudioController;
  /** A place or screen another route asked for (Settings' rail); read once, at mount. */
  launch?: LaunchRequest;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  // Before anything writes the place memory: the intro is only for a profile that already had one.
  const [filesIntro, setFilesIntro] = useState(initFilesIntro);
  const [placeMemory] = useState(readPlaceMemory);
  const [launch] = useState(() =>
    resolveLaunch({
      preference: launchRequest?.place ?? launchPlace(),
      memory: placeMemory,
      lastSession: readLastSession(),
    })
  );
  const remembered = launch.session;
  const [townFocus, setTownFocus] = useState<
    (TownFocus & { account: string; artifact?: ChatArtifactSummary; answered?: true }) | null
  >(null);
  const townFocusId = townFocus && townFocus.target.type !== 'artifact' ? townFocus.target.id : null;
  // The session to restore, the open one and the one shown in the Town are fetched even when no loaded page holds them.
  const keepIds = useMemo(
    () => [remembered?.id, isSessionDraft(activeId) ? null : activeId, townFocusId].filter((id): id is string => !!id),
    [remembered, activeId, townFocusId]
  );
  const {
    sessions,
    loading,
    hostListings,
    reload,
    createStudio,
    creatingCode,
    codeError,
    clearCodeError,
    remove,
    togglePin,
    setOrchestratorLabel,
    toggleArchived,
    rename,
    renameError,
    clearRenameError,
    apply,
    hasMore,
    loadingMore,
    loadMore,
    total: sessionTotal,
    searchSessions,
  } = useSessions(keepIds);
  const sessionPaging = useMemo(
    () => ({ hasMore, loadingMore, onLoadMore: loadMore, total: sessionTotal }),
    [hasMore, loadingMore, loadMore, sessionTotal]
  );
  const {
    sections: userSections,
    actions: sectionActions,
    adopt: adoptSections,
    placementFailed: reportPlacementFailure,
    error: sectionError,
    dismissError: dismissSectionError,
  } = useSidebarSections();
  const [place, setPlace] = useState<Place>(launch.place);
  // The session mode the list filters by and New starts. A session place sets it; Studio leaves
  // it alone, so the conversation open underneath stays open for the return trip.
  const [mode, setModeOnly] = useState<SessionPlace>(launch.mode);
  /** Opening a session in a mode takes the user to that mode's place. */
  const setMode = useCallback((next: SessionPlace) => {
    setModeOnly(next);
    setPlace(next);
  }, []);
  const onRestore = useCallback((session: ChatSessionSummary | null) => {
    const restoredMode = session && isSessionPlace(session.mode) ? session.mode : 'chat';
    setModeOnly(current => (session ? restoredMode : current));
    // Studio, Agents and Library are not where a session opens, so a restore leaves the user there.
    setPlace(current => (!isSessionPlace(current) || !session ? current : restoredMode));
    if (session) setActiveId(session.id);
  }, []);
  const rememberedHost = useSessionHost(remembered?.id);
  const hostEntries = useHostEntries();
  const hostsListed = hostEntries.length > 0;
  const gate = restoreGate({
    rememberedHost,
    listing: hostListings.get(rememberedHost),
    hostsListed,
    localLoading: loading,
    listed: !!remembered && sessions.some(session => session.id === remembered.id),
  });
  const restoring = useLastSession({
    remembered,
    loading: gate.wait,
    forgetIfGone: gate.forgetIfGone,
    sessions,
    activeId,
    onRestore,
  });
  // Where each opened remote session lives, so the next launch asks its host for it.
  const activeHost = useSessionHost(activeId);
  useEffect(() => {
    if (activeId && !isSessionDraft(activeId)) sessionHostMemory.remember(activeId, activeHost);
  }, [activeId, activeHost]);
  const detectingFirstPlace = useFirstLaunchPlace(launch.firstLaunch, setMode);
  // Until this is false the shell does not know which conversation it will show, so it draws
  // none of the empty-state copy that would otherwise flash up before the real one.
  const settling = loading || restoring || detectingFirstPlace;
  const [importedInline] = useImportedInline();

  const [addFolderAlerts, setAddFolderAlerts] = useState<Record<string, AddFolderAlert>>({});
  const clearAddFolderAlert = useCallback(
    (chatId: string) =>
      setAddFolderAlerts(current => {
        if (!(chatId in current)) return current;
        const { [chatId]: _dropped, ...rest } = current;
        return rest;
      }),
    []
  );
  // A temporary chat is never in `sessions`, so this is what tells it apart from one that is gone.
  const [temporaryIds, setTemporaryIds] = useState<ReadonlySet<string>>(() => new Set());
  const rememberTemporary = useCallback(
    (id: string) => setTemporaryIds(current => (current.has(id) ? current : new Set(current).add(id))),
    []
  );
  const openCreatedSession = useCallback(
    (id: string, options?: { temporary: true }) => {
      if (options?.temporary) rememberTemporary(id);
      if (activeId && isSessionDraft(activeId) && readSurface(activeId) === 'orchestrate') {
        writeLayout(id, readLayout(activeId));
        writeSurface(id, 'orchestrate');
        forgetSessionPrefs(activeId);
      }
      setActiveId(id);
    },
    [activeId, rememberTemporary]
  );
  const sessionDraft = useSessionDraft(openCreatedSession, reload);
  const persistedId = isSessionDraft(activeId) ? null : activeId;
  const capabilities = useSessionCapabilities(activeId);
  const offeredCommands = useMemo(() => offeredCommandNames(capabilities), [capabilities]);
  // A remote session's grounding is changed over IPC today, so only its draft can edit it.
  const groundingLocked = !capabilities.desktopChat && !isSessionDraft(activeId);
  // The id the IPC-backed hooks act on: none for a session on another host, which Desktop's main
  // process does not hold.
  const ipcSessionId = capabilities.desktopChat ? persistedId : null;
  const persistedConversation = useConversation(persistedId, apply, clearAddFolderAlert);
  const conversation = sessionDraft.wrap(persistedConversation);
  const draftActive = isSessionDraft(activeId);
  // The header follows the sidebar's copy of the title, so a rename from any row - including
  // its optimistic title and any rollback - shows above the thread too.
  const activeSummary = useMemo(() => sessions.find(session => session.id === activeId), [sessions, activeId]);
  // The conversation still holds the previous chat while the next one opens.
  const loadedModel =
    persistedConversation.session?.id === persistedId ? persistedConversation.session?.model : undefined;
  const openModel = loadedModel ?? activeSummary?.model;
  const setFeedbackChat = useFeedbackStore(state => state.setOpenChat);
  useEffect(() => {
    setFeedbackChat(persistedId ? { sessionId: persistedId, model: openModel } : null);
    return () => setFeedbackChat(null);
  }, [persistedId, openModel, setFeedbackChat]);
  // A conversation picked before its transcript has been read would otherwise show the empty
  // thread's "send a message" line for a frame - or, on a switch, the PREVIOUS conversation's
  // transcript under this one's id until the read lands.
  const openFailed = !!activeId && conversation.openFailure?.sessionId === activeId;
  const opening = settling || (!!activeId && conversation.session?.id !== activeId && !openFailed);
  // The composer's per-chat settings show conversation.session: the previous chat's while opening, and
  // after a failed open none or the copy last seen, which is read-only.
  const chatSettingsLocked = !activeId || settling || conversation.session?.id !== activeId || openFailed;
  const spawnSuggestions = useSpawnSuggestions(capabilities.desktopChat ? conversation.session : null);
  const [spawnLocation] = useSpawnLocation();
  const heldRelays = useHeldRelays(ipcSessionId);
  const taskDecisions = useTaskDecisions();
  const markSessionStart = useSessionStartTiming(sessions);
  const startSuggestion = spawnSuggestions.start;
  const onStartSuggestion = useCallback(
    (request: Parameters<typeof startSuggestion>[0]) => {
      if (request.placement !== 'here') markSessionStart('suggestion');
      return startSuggestion(request);
    },
    [startSuggestion, markSessionStart]
  );
  const background = useBackgroundProcesses(capabilities.background ? persistedId : null);
  const loop = useLoop(capabilities.loops ? persistedId : null);
  const videoJobs = useVideoJobs(ipcSessionId);
  const draftSession = draftActive ? sessionDraft.session : null;
  const skillsScope: SkillsScope | null = persistedId
    ? { sessionId: persistedId }
    : draftActive
      ? { draftDirectory: draftSession?.mode === 'code' ? (draftSession.project?.directory ?? null) : null }
      : null;
  const skills = useSkills(
    skillsScope,
    skillsSourceFor(activeHost, capabilities, servingHostIds(hostEntries).includes(activeHost))
  );
  const localMode = isLocalMode(auth);
  const catalog = useModelCatalog(localMode);
  const sessionCopy = useSessionCopy(catalog.models);
  const { copyText, engineOf, notifyFailure, exportReply } = sessionCopy;
  const onExportReply = useCallback(
    (messageId: string) => {
      if (ipcSessionId) void exportReply(ipcSessionId, messageId);
    },
    [ipcSessionId, exportReply]
  );
  const agentDevTools = useMemo(() => ({ copyText, engineOf, notifyFailure }), [copyText, engineOf, notifyFailure]);
  const noLocal = localMode ? noLocalModels(catalog) : null;
  // A remote host is signed in to this environment (HostLink checks it), so it offers the same
  // hosted models; this machine's local engine is not one it can run.
  // A chat synced with the web sends its turns to the server, so it offers the server's list instead.
  const linkedWebChat = !!conversation.session && isLinkedWebSession(conversation.session);
  const shareableHere = showsHeaderShare(capabilities.desktopChat, conversation.session?.importOrigin);
  const [shareOpen, setShareOpen] = useState(false);
  // A chat switch behind the dialog (a keyboard shortcut) must not carry one chat's link to another.
  useEffect(() => setShareOpen(false), [activeId]);
  const [importState] = useClaudeImport();
  const webSyncOn = !!importState?.signedIn && importState.web.settings.enabled;
  const projectsOn = webSyncOn && mode === 'chat';
  // The Agents board lists web chats whichever mode it was opened from.
  const projectCatalogOn = projectsOn || (webSyncOn && place === 'agents');
  const webProjectsState = useWebProjects(projectCatalogOn);
  const [projectReveal, setProjectReveal] = useState<{ sessionId: string; at: number } | undefined>(undefined);
  const draftMayStartOnWeb =
    !!draftSession && activeHost === LOCAL_HOST_ID && webSyncOn && draftCanStartOnWeb(draftSession);
  const webChatCatalog = useWebChatModelCatalog(linkedWebChat || draftMayStartOnWeb);
  // History stays readable offline; only sending waits for the connection (or a local copy).
  const online = useOnline();
  const linkedOffline = linkedWebChat && !online;
  // The first send can still start a local chat (an attachment or a skill); main decides then.
  const blankChatSyncsWithWeb =
    linkedWebChat ||
    (draftMayStartOnWeb && webChatCatalog.models.some(model => model.id === draftSession?.model && !model.unavailable));
  const pickerCatalog = useMemo(() => {
    const base = linkedWebChat ? webChatCatalog : catalog;
    return capabilities.models ? base : { ...base, models: base.models.filter(model => !isLocalBackend(model)) };
  }, [capabilities.models, catalog, linkedWebChat, webChatCatalog]);
  const modelServers = useModelServers();
  const savedServers = useMemo(() => modelServers?.filter(server => !server.local), [modelServers]);
  const switchServers = useMemo(
    () => (capabilities.models ? (savedServers ?? []) : []),
    [capabilities.models, savedServers]
  );
  const modelSwitches = useModelSwitches(conversation.messages, conversation.session ?? null, {
    models: pickerCatalog.models,
    servers: switchServers,
  });
  const {
    statuses,
    preparing,
    unreadReplies,
    background: backgroundJobs,
    loaded: statusesLoaded,
  } = useSessionStatusFeed();
  const prSummaries = usePrSummaries();
  // From main's status feed, so the production editor stays locked while a directed turn runs even with its panel closed.
  const directingProductionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (!session.productionId) continue;
      const status = statuses.get(session.id);
      if (status === 'processing' || status === 'needs-action') ids.add(session.productionId);
    }
    return ids;
  }, [sessions, statuses]);
  // Mirrors directedSessionFor in main/chat/productions/registerDirect.ts: the newest unarchived one wins.
  const directedSessions = useMemo(() => {
    const newest = new Map<string, { id: string; updatedAt: string }>();
    for (const session of sessions) {
      if (!session.productionId || session.archived) continue;
      const seen = newest.get(session.productionId);
      if (!seen || session.updatedAt > seen.updatedAt) {
        newest.set(session.productionId, { id: session.id, updatedAt: session.updatedAt });
      }
    }
    return new Map([...newest].map(([productionId, session]) => [productionId, session.id]));
  }, [sessions]);
  // Both derive from the pushed status feed and the session list, so they move with no polling.
  const needsYou = useMemo(
    () => needsYouBadgeCount(statuses, sessions, unreadReplies),
    [statuses, sessions, unreadReplies]
  );
  const boardProjects = projectCatalogOn && webProjectsState.status === 'ready' ? webProjectsState.projects : undefined;
  const board = useMemo(
    () => agentsBoard(sessions, statuses, unreadReplies, backgroundJobs, boardProjects),
    [sessions, statuses, unreadReplies, backgroundJobs, boardProjects]
  );
  const [collapsed, setCollapsed] = useState(false);
  const glow = useAmbientGlow();
  const [screen, setScreen] = useState<ChatScreen>(launchRequest?.screen ?? 'conversation');
  useEffect(() => {
    if (!draftActive || screen !== 'conversation' || sessionDraft.session?.mode !== mode) {
      sessionDraft.discard();
      if (draftActive) setActiveId(null);
    }
  }, [draftActive, screen, mode, sessionDraft.discard, sessionDraft.session?.mode]);
  // Window chrome, so it is remembered per machine rather than per conversation. Seeded from
  // storage on the first render and written back on every change, which is the whole of the
  // persistence - see backgroundTasks.ts for the keys and the blocked-storage fallback.
  const [tasksOpen, setTasksOpen] = useState(() => readPanelFlag('open'));
  const [tasksWide, setTasksWide] = useState(() => readPanelFlag('wide'));
  // Per conversation, like the terminal: see paneSessions.ts.
  const [browserSessions, setBrowserSessions] = useState(() => readPaneSessions(BROWSER_PANE_SESSIONS_KEY));
  const simulatorView = useSimulatorView();
  // The one conversation the simulator pane is open in: main streams a single device for the app.
  const [simulatorFor, setSimulatorFor] = useState<string | null>(null);
  const darkMode = useTheme().palette.mode === 'dark';
  // Mounted here rather than in the pane so builds, GLB writes and screenshots keep working while it
  // is closed. Each conversation has its own model: the pane follows this one, and the background
  // builds keep every other conversation's model tools working.
  const modelEngine = useModelEngine(darkMode, ipcSessionId);
  useModelBackgroundBuilds(ipcSessionId, darkMode);
  const [modelSessions, setModelSessions] = useState(() => readPaneSessions(MODEL_PANE_SESSIONS_KEY));
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioArea, setStudioArea] = useState<StudioArea>(placeMemory?.studio ?? 'create');
  const [studioKind, setStudioKind] = useState<StudioMediaKind | null>(null);
  const inStudio = place === 'studio';
  const inAgents = place === 'agents';
  // The conversation's side panels (tasks, browser, files, model, simulator) belong to Chat and Code.
  const inSessionPlace = isSessionPlace(place);
  const inLibrary = place === 'library';
  const [libraryFilter, setLibraryFilter] = useState<LibraryView>('files');
  const inFiles = inLibrary && libraryFilter === 'files';
  useEffect(() => {
    if (inLibrary) setFilesIntro(recordFilesVisit);
  }, [inLibrary]);
  const inArtifacts = place === 'artifacts';
  // Bumped by the place's refresh button: the list and the filter counts re-read together.
  const [artifactsReload, setArtifactsReload] = useState(0);
  const [studioRegion, studioWidth] = useElementWidth();
  const studioContainer = useRef<HTMLDivElement | null>(null);
  const setStudioRegion = useCallback(
    (node: HTMLDivElement | null) => {
      studioContainer.current = node;
      studioRegion(node);
    },
    [studioRegion]
  );
  const studioAccountKey = `${auth?.environment.url ?? ''}:${auth?.user?.id ?? ''}:${auth?.status ?? ''}`;
  const fileUploads = useFileUploads(window.b4m.accountFiles, studioAccountKey, inLibrary);
  const startFileUploads = fileUploads.start;
  const bobAvailability = useOptionalPlaceAvailability(window.b4m.bob, studioAccountKey);
  const townSignedIn = auth?.status === 'signed-in' && auth.busy === 'idle' && !auth.reauthRequired;
  const townAvailability = useOptionalPlaceAvailability(
    townSignedIn ? window.b4m.town : undefined,
    `${studioAccountKey}:${townSignedIn}`
  );
  const optionalPlaces = useMemo(() => {
    const offered: Place[] = [];
    if (bobAvailability === 'available') offered.push('bob');
    if (townAvailability === 'available') offered.push('town');
    return offered;
  }, [bobAvailability, townAvailability]);
  const inBob = place === 'bob' && bobAvailability === 'available';
  const inTown = place === 'town' && townAvailability === 'available';
  const placeAvailability = place === 'bob' ? bobAvailability : place === 'town' ? townAvailability : 'available';
  useEffect(() => {
    if (placeAvailability !== null && placeAvailability !== 'available') setPlace(mode);
  }, [placeAvailability, mode]);
  // The Studio place saves into its own session; the pane beside a conversation saves into that one.
  const studioSession = useStudioSession({
    active: inStudio,
    loading,
    sessions,
    remembered: placeMemory?.studioSession ?? null,
    create: createStudio,
  });
  const studioSelect = studioSession.select;
  const studioTarget = inStudio ? studioSession.sessionId : ipcSessionId;
  const studioPlaceReason = studioSession.error ?? (studioSession.sessionId ? undefined : STUDIO_STARTING);
  const liveStudio = useStudioController(studioTarget, (studioOpen || inStudio) && !suppliedStudio, studioAccountKey);
  const studio = suppliedStudio ?? liveStudio;
  // Per conversation rather than one flag: see terminalPanelState.ts.
  const [terminalSessions, setTerminalSessions] = useState(readTerminalOpenSessions);
  // Which conversation last asked for the keyboard to go to its terminal; see TerminalPanel.
  const [terminalFocus, setTerminalFocus] = useState<{ sessionId: string; seq: number } | null>(null);
  // Keyed on the session alone: a host that blips to reconnecting drops the capability for a
  // moment, and that must not clear what is staged or in flight. The controls are gated instead.
  const draft = useAttachmentDraft(activeId, activeHost);
  const nextPrompt = usePromptSuggestion(ipcSessionId);
  const blankChatId =
    screen === 'conversation' &&
    !opening &&
    activeId &&
    conversation.session?.mode === 'chat' &&
    conversation.messages.length === 0
      ? activeId
      : null;
  const creationTools = useCreationTools(
    `${auth?.status ?? 'none'}:${auth?.environment.url ?? ''}:${auth?.user?.id ?? 'device-local'}`,
    blankChatId,
    conversation.session?.model
  );
  // Cleared once the composer takes it, or a composer remounted by another screen would take it again.
  const [composerFill, setComposerFill] = useState<ComposerFill | null>(null);
  const fillSeq = useRef(0);
  const fillComposer = useCallback((text: string) => setComposerFill({ id: ++fillSeq.current, text }), []);
  const clearComposerFill = useCallback(() => setComposerFill(null), []);
  const [composerFocus, setComposerFocus] = useState(0);
  const temporaryChat = conversation.session?.temporary === true;
  const temporaryOpen =
    !!persistedId && (temporaryIds.has(persistedId) || (conversation.session?.id === persistedId && temporaryChat));
  const reopenTemporary = useCallback(
    (id: string) => {
      rememberTemporary(id);
      setScreen('conversation');
      setMode('chat');
      setActiveId(id);
      setComposerFocus(request => request + 1);
    },
    [setMode, rememberTemporary]
  );
  const temporaryLeave = useTemporaryChatLeave(persistedId, temporaryOpen, reopenTemporary);
  // Per conversation, like the composer's own drafts: a quote waits in the one it was taken in.
  // One quote at a time - a second Reply replaces the first, so "Regarding:" always names exactly
  // one passage; to discuss a longer stretch, highlight the longer stretch.
  const [quotes, setQuotes] = useState<Readonly<Record<string, string>>>({});
  // Keyed by the conversation it was raised in, so it does not follow the user into another one.
  const [sideChatError, setSideChatError] = useState<{ sessionId: string; error: string } | null>(null);
  // Only the conversation screen counts as showing one: main polls what is on screen faster.
  const pullRequest = usePullRequest(screen === 'conversation' ? ipcSessionId : null);
  // What the browser pane trades width with; see BrowserPane.
  const conversationColumn = useRef<HTMLDivElement | null>(null);
  const panelPrefs = useSessionPanelPrefs();
  // The thread region the session panel floats over; its width decides docked or popover.
  const [threadRegion, threadRegionWidth] = useElementWidth<HTMLDivElement>();
  const [panelPopoverOpen, setPanelPopoverOpen] = useState(false);
  const panelToggle = useRef<HTMLButtonElement | null>(null);
  const panesMenuButtonRef = useRef<HTMLButtonElement>(null);

  // The listing the market opens onto, when it was opened for one (an update badge).
  const [marketListing, setMarketListing] = useState<SkillMarketListingRef | null>(null);
  const openSkillMarket = useCallback((listing?: SkillMarketListingRef) => {
    setMarketListing(listing ?? null);
    setScreen('skill-market');
  }, []);

  const setTasksPanelOpen = useCallback((next: boolean) => {
    setTasksOpen(next);
    writePanelFlag('open', next);
  }, []);
  const toggleTasksWide = useCallback(() => {
    setTasksWide(current => {
      writePanelFlag('wide', !current);
      return !current;
    });
  }, []);
  // The agent attaching a device (simulator_view) is the user asking to watch, so it opens the pane.
  const simulatorAttached = simulatorView.status !== 'idle';
  // Read through a ref so a session switch alone never moves the pane; only a new attach does.
  const simulatorAttachSession = useRef(activeId);
  simulatorAttachSession.current = activeId;
  useEffect(() => {
    if (simulatorAttached) setSimulatorFor(simulatorAttachSession.current);
  }, [simulatorAttached]);
  const simulatorOpen = !!activeId && simulatorFor === activeId;
  // Closing stops the stream: nothing should keep capturing a screen nobody is looking at.
  const toggleSimulator = useCallback(() => {
    if (simulatorOpen) {
      void window.b4m.simulator.detach();
      setSimulatorFor(null);
    } else if (activeId) setSimulatorFor(activeId);
  }, [activeId, simulatorOpen]);
  const modelOpen = !!activeId && modelSessions.includes(activeId);
  const setModelPaneOpen = useCallback((sessionId: string, open: boolean) => {
    setModelSessions(current => {
      const next = withPaneOpen(current, sessionId, open);
      writePaneSessions(MODEL_PANE_SESSIONS_KEY, next);
      return next;
    });
  }, []);
  // The agent opening a model (model_view) is the user asking to see it, so a path the conversation
  // has not shown yet opens its pane. Remembering the path keeps a pane the user closed closed when
  // they come back to the conversation.
  const modelPath = modelEngine.state.path;
  const modelPathsShown = useRef(new Map<string, string>());
  useEffect(() => {
    if (!activeId || !modelPath || modelPathsShown.current.get(activeId) === modelPath) return;
    modelPathsShown.current.set(activeId, modelPath);
    setModelPaneOpen(activeId, true);
  }, [activeId, modelPath, setModelPaneOpen]);
  const toggleModel = useCallback(() => {
    if (activeId) setModelPaneOpen(activeId, !modelOpen);
  }, [activeId, modelOpen, setModelPaneOpen]);
  // The file a link opened, held for the conversation it was opened in so it never follows the
  // user into another one. `requested` is the path as the reply wrote it, which main re-resolves.
  const [openFile, setOpenFile] = useState<{ sessionId: string; requested: string; view: TextFileView } | null>(null);
  // The artifact pane, bound to its conversation the same way; it and the file pane never show together.
  const [openArtifact, setOpenArtifact] = useState<
    (ArtifactPaneState & { opener: HTMLElement | null; focusOnOpen: boolean }) | null
  >(null);
  const fileSelectionEpoch = useRef(0);
  const showFile = useCallback<ShowFile>(
    (requested, view) => {
      if (!activeId) return;
      setOpenArtifact(null);
      setOpenFile({ sessionId: activeId, requested, view });
    },
    [activeId]
  );
  const closeFile = useCallback(() => {
    fileSelectionEpoch.current += 1;
    setOpenFile(null);
  }, []);
  const openFileExternally = useCallback(
    (requested: string) =>
      activeId
        ? window.b4m.chat.openFilePath(activeId, requested)
        : Promise.resolve({ ok: false as const, error: 'No conversation is open.' }),
    [activeId]
  );
  const browserOpen = !!activeId && browserSessions.includes(activeId);
  const setBrowserPaneOpen = useCallback((sessionId: string, open: boolean) => {
    setBrowserSessions(current => {
      const next = withPaneOpen(current, sessionId, open);
      writePaneSessions(BROWSER_PANE_SESSIONS_KEY, next);
      return next;
    });
  }, []);
  const toggleBrowser = useCallback(() => {
    if (activeId) setBrowserPaneOpen(activeId, !browserOpen);
  }, [activeId, browserOpen, setBrowserPaneOpen]);

  const selectSession = useCallback(
    (sessionId: string) => {
      // History search spans both modes, so the owning mode follows the selected result.
      const selected = sessions.find(session => session.id === sessionId);
      setScreen('conversation');
      // A Studio session is never a conversation in the list: it opens as the Studio place's Create.
      if (selected?.mode === 'studio') {
        studioSelect(selected.id);
        setStudioArea('create');
        setPlace('studio');
        return;
      }
      if (selected) setMode(selected.mode);
      setActiveId(sessionId);
      markSessionViewed(sessionId);
    },
    [sessions, studioSelect]
  );

  // A cut card in any chat can ask for a production; the Productions tab picks the request up once mounted.
  useEffect(
    () =>
      onOpenProduction(() => {
        setStudioArea('productions');
        setPlace('studio');
      }),
    []
  );

  const terminalOpen = !!activeId && terminalSessions.includes(activeId);
  const setTerminalOpen = useCallback((sessionId: string, open: boolean) => {
    setTerminalSessions(current => {
      const next = withTerminalOpen(current, sessionId, open);
      writeTerminalOpenSessions(next);
      return next;
    });
  }, []);
  const toggleTerminal = useCallback(() => {
    if (!activeId) return;
    setTerminalOpen(activeId, !terminalOpen);
    if (!terminalOpen) setTerminalFocus(current => ({ sessionId: activeId, seq: (current?.seq ?? 0) + 1 }));
  }, [activeId, terminalOpen, setTerminalOpen]);
  const hideTerminal = useCallback(() => {
    if (activeId) setTerminalOpen(activeId, false);
  }, [activeId, setTerminalOpen]);

  // A focus request belongs to the conversation it was made in; switching away and back must not
  // pull the keyboard out of the composer.
  useEffect(() => setTerminalFocus(null), [activeId]);

  const toggleTerminalRef = useRef(toggleTerminal);
  toggleTerminalRef.current = toggleTerminal;
  const screenRef = useRef(screen);
  screenRef.current = screen;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTerminalToggle(event) || screenRef.current !== 'conversation') return;
      event.preventDefault();
      toggleTerminalRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const showBrowserPane = useCallback(() => {
    if (activeId) setBrowserPaneOpen(activeId, true);
  }, [activeId, setBrowserPaneOpen]);
  const setHistory = conversation.setHistory;
  const onHistory = useCallback((enabled: boolean) => void setHistory(enabled), [setHistory]);
  const openInBrowserPane = useCallback(
    (url: string) => openInSessionBrowser(url, activeId, showBrowserPane),
    [activeId, showBrowserPane]
  );
  const openArtifactInBrowserPane = useCallback(
    (artifact: Pick<ChatArtifact, 'title' | 'content' | 'identifier'>) =>
      openArtifactInSessionBrowser(artifact, activeId, showBrowserPane),
    [activeId, showBrowserPane]
  );
  const artifactsInSession = useMemo(() => sessionArtifacts(conversation.messages), [conversation.messages]);
  const reportedChildIds = useMemo(
    () =>
      new Set(
        conversation.messages.flatMap(message => {
          const id = message.reportedChildId ?? message.childReport?.sessionId;
          return id ? [id] : [];
        })
      ),
    [conversation.messages]
  );
  const artifactRows = useRef(artifactsInSession);
  artifactRows.current = artifactsInSession;
  const openArtifactPane = useCallback(
    (key: string, artifactId: string, opener: HTMLElement | null) => {
      if (!activeId) return;
      closeFile();
      setOpenArtifact({ ...openAt(activeId, key, artifactId, artifactRows.current), opener, focusOnOpen: true });
    },
    [activeId, closeFile]
  );
  const openArtifactNow = useRef(openArtifact);
  openArtifactNow.current = openArtifact;
  // Returned after the pane unmounts, once a covering pane has taken `inert` off the conversation.
  const focusAfterClose = useRef<{ opener: HTMLElement | null } | null>(null);
  const closeArtifact = useCallback(() => {
    focusAfterClose.current = { opener: openArtifactNow.current?.opener ?? null };
    setOpenArtifact(null);
  }, []);
  useEffect(() => {
    if (openArtifact || !focusAfterClose.current) return;
    returnFocus(focusAfterClose.current.opener, conversationColumn.current);
    focusAfterClose.current = null;
  }, [openArtifact]);
  const artifactOpenFocused = useCallback(
    () => setOpenArtifact(current => current && { ...current, focusOnOpen: false }),
    []
  );
  const selectArtifactVersion = useCallback(
    (pinnedId: string | null) => setOpenArtifact(current => current && { ...current, pinnedId }),
    []
  );
  // The overflow menu's item unmounts as it closes, so focus goes back to the menu's own button.
  const openSessionArtifact = useCallback(
    ({ key, artifact }: SessionArtifact) =>
      openArtifactPane(key, artifact.id, document.querySelector<HTMLElement>('[data-testid="chat-header-menu-btn"]')),
    [openArtifactPane]
  );
  // Keyed on this signature and read through artifactRows, so it is rebuilt when the set of versions
  // changes, not per streamed token, and the memoized turns' cards do not re-render with every token.
  const artifactSignature = artifactsInSession
    .map(row => `${row.key}:${row.versions.map(version => version.artifact.id).join(',')}`)
    .join('|');
  const artifactPaneContext = useMemo(() => {
    const index = artifactVersionIndex(artifactRows.current);
    return {
      open: (artifactId: string, opener: HTMLElement) => {
        const at = index.get(artifactId);
        if (at) openArtifactPane(at.key, artifactId, opener);
      },
      versionOf: (artifactId: string) => index.get(artifactId),
    };
  }, [artifactSignature, openArtifactPane]);
  // Settled on its own conversation's transcript only: mid-switch the messages are another one's.
  const shownArtifact =
    openArtifact && openArtifact.sessionId === activeId && !opening
      ? resolveShown(openArtifact, artifactsInSession)
      : null;
  useEffect(() => {
    if (shownArtifact === 'gone') closeArtifact();
  }, [shownArtifact, closeArtifact]);

  // In All files a drop uploads; in Generated media it does nothing; anywhere else it attaches.
  const onFilesDropped = useCallback(
    (files: File[]) => {
      if (inFiles) void toAttachmentInputs(files).then(startFileUploads);
      else if (!inLibrary) void toAttachmentInputs(files).then(inputs => draft.add(inputs));
    },
    [draft, inFiles, inLibrary, startFileUploads]
  );
  const drop = useFileDrop(onFilesDropped, inFiles || (!inLibrary && !!activeId && capabilities.attachments));

  /**
   * Whether the conversation's model is known NOT to read images.
   *
   * Only an explicit `false` blocks. The catalog carries the flag for the backends that report
   * it and is silent for the rest, so treating silence as "no" would refuse images on models
   * that handle them - the same reasoning the model picker applies to an unreadable list.
   */
  const modelOption = findModelOption(catalog.models, conversation.session?.model);
  // The last good read per model, so a failed re-read leaves the defaults it had rather than none.
  const [storedDefaults, setStoredDefaults] = useState<ReadonlyMap<string, ModelSettings | null>>(() => new Map());
  // A failed read, under the conversation whose model it was for.
  const [defaultsReadFailures, setDefaultsReadFailures] = useState<
    ReadonlyMap<string, { modelId: string; error: unknown }>
  >(() => new Map());
  const clearDefaultsReadFailure = useCallback(
    (sessionId: string) =>
      setDefaultsReadFailures(current => {
        if (!current.has(sessionId)) return current;
        const next = new Map(current);
        next.delete(sessionId);
        return next;
      }),
    []
  );
  const defaultsModelId = modelOption && isLocalModel(modelOption.id) ? modelOption.id : null;
  const defaultsSessionId = conversation.session?.id ?? null;
  const modelDefaults = defaultsModelId ? (storedDefaults.get(defaultsModelId) ?? null) : null;
  const defaultEffort = modelDefaults?.effort ?? null;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  // Re-read on opening a chat and on returning from the Models screen, where the defaults are edited.
  useEffect(() => {
    if (!defaultsModelId || !defaultsSessionId || screen !== 'conversation') return;
    let live = true;
    const current = () => live && activeIdRef.current === defaultsSessionId;
    void Promise.resolve()
      .then(() => window.b4m.chat.getModelSettings(defaultsModelId))
      .then(
        settings => {
          if (!current()) return;
          setStoredDefaults(stored => new Map(stored).set(defaultsModelId, settings ?? null));
          clearDefaultsReadFailure(defaultsSessionId);
          // Also drop this model's failures stored for other chats: the read they report has since succeeded.
          setDefaultsReadFailures(failures => {
            const next = new Map(failures);
            for (const [id, failure] of failures) if (failure.modelId === defaultsModelId) next.delete(id);
            return next.size === failures.size ? failures : next;
          });
        },
        error => {
          if (!current()) return;
          setDefaultsReadFailures(failures =>
            new Map(failures).set(defaultsSessionId, { modelId: defaultsModelId, error })
          );
        }
      );
    return () => {
      live = false;
    };
  }, [defaultsModelId, defaultsSessionId, screen, clearDefaultsReadFailure]);
  const defaultsReadFailure =
    defaultsSessionId && defaultsSessionId === activeId ? defaultsReadFailures.get(defaultsSessionId) : undefined;
  const defaultsReadError =
    defaultsReadFailure && defaultsReadFailure.modelId === defaultsModelId
      ? failure(
          storedDefaults.has(defaultsReadFailure.modelId)
            ? "Desktop could not re-read this model's defaults from the Models screen, so Params and effort show the last ones it read, which may be out of date"
            : "Desktop could not read this model's defaults from the Models screen, so Params and effort show the built-in ones, which may not match what this chat sends",
          defaultsReadFailure.error
        ).text
      : null;
  const sessionCacheTtl = conversation.session?.promptCacheTtl ?? DEFAULT_PROMPT_CACHE_TTL;
  // Main sends the hour only to a model that takes it; see ChatService cacheTtlField.
  const cacheTtlFor = (model: ChatModelOption | undefined): PromptCacheTtl =>
    model?.supportsOneHourCache ? sessionCacheTtl : DEFAULT_PROMPT_CACHE_TTL;
  const modelsInUse = useMemo<ModelsInUse>(() => {
    const inUse = (id: string | undefined) => {
      const model = catalog.models.find(candidate => candidate.id === id && isLocalBackend(candidate));
      return model ? { serverId: model.server?.id ?? LOCAL_SERVER_ID, name: model.name } : null;
    };
    return {
      active: inUse(conversation.session?.model),
      conversations: sessions.filter(session => !session.archived).flatMap(session => inUse(session.model) ?? []),
    };
  }, [catalog.models, conversation.session?.model, sessions]);
  const block = composerBlock(
    noLocal,
    modelOption?.supportsVision === false && draft.attachments.some(attachment => attachment.kind === 'image')
      ? `${modelOption.name} cannot read images. Pick a model that can, or remove the image before sending.`
      : null
  );
  // The registry alone says whether the host is connected, for this banner and for the open error.
  const hostBlock = useHostSendBlock(activeHost, openFailed ? 'open' : 'send');
  const openError =
    openFailed && !hostBlock.reason ? `Could not open this conversation. ${conversation.openFailure?.detail}` : null;
  const blockedReason = block.reason ?? hostBlock.reason ?? (linkedOffline ? LINKED_OFFLINE_REASON : null);
  const offerLocalCopy = conversation.offerLocalCopy;
  const blockedAction =
    block.action === 'open-models'
      ? { label: 'Open Models', onClick: () => setScreen('models') }
      : block.reason
        ? null
        : (hostBlock.action ??
          (linkedOffline && !hostBlock.reason
            ? { label: 'Continue as local copy', onClick: () => offerLocalCopy('offline') }
            : null));
  const reloadCatalog = catalog.reload;
  const blockedNotice =
    noLocal?.fix === 'start-ollama' ? (
      <ComposerOllamaNotice
        sessionId={activeId}
        launch={modelServers?.find(server => server.id === LOCAL_SERVER_ID)?.launch}
        reload={() => void reloadCatalog()}
      />
    ) : null;

  // Main saves the model a send would use as soon as one is listed, so the picker shows it.
  const settleLocalModel = conversation.settleLocalModel;
  const settledFor = useRef<string | null>(null);
  const sessionModel = conversation.session?.model;
  const sessionKey = conversation.session?.id;
  const listed = catalog.models.length > 0 && !catalog.loading;
  const modelListed = !!findModelOption(catalog.models, sessionModel);
  useEffect(() => {
    if (!localMode || !listed || !sessionKey || !sessionModel || modelListed) return;
    const key = `${sessionKey}:${sessionModel}:${catalog.models[0]?.id}`;
    if (settledFor.current === key) return;
    settledFor.current = key;
    void settleLocalModel();
  }, [localMode, listed, sessionKey, sessionModel, modelListed, catalog.models, settleLocalModel]);

  // A Code session with no project has no working directory, so main refuses the turn. The
  // centered workspace form is the thing to act on, and the composer names the state in one word
  // where the reader already looks for "can I send?". Main's refusal stays as the guard.
  const unbound = conversation.session?.mode === 'code' && !conversation.session.project;
  // Model tools exist only in Code sessions bound to a folder; an already-open model stays reachable anywhere.
  const modelAvailable =
    screen === 'conversation' &&
    ((conversation.session?.mode === 'code' && !unbound) || modelEngine.state.path !== null);

  /**
   * Whether this conversation HAS an agent browser to show.
   *
   * A conversation is all it takes, which is the same condition main offers the browser tools
   * on: the page is keyed on the conversation id and nothing about it is project-shaped. The
   * one thing it cannot do is belong to no conversation, so the toggle stays on screen and
   * disabled on the empty window rather than disappearing from it.
   */
  const browserAvailable = !!persistedId && capabilities.browser;

  // The header's pane toggles. The simulator and 3D model are left out where they cannot exist;
  // terminal and browser only lack a conversation, so they stay listed and say so.
  // A session on another host has neither pane yet, so they are left out rather than listed.
  const paneControls: PaneControl[] = [
    ...(capabilities.terminal
      ? [
          {
            id: 'terminal' as const,
            open: terminalOpen,
            unavailableReason: persistedId ? undefined : 'Open a conversation to use the terminal.',
            onToggle: toggleTerminal,
          },
        ]
      : []),
    ...(capabilities.browser
      ? [
          {
            id: 'browser' as const,
            open: browserOpen && browserAvailable,
            unavailableReason: browserAvailable ? undefined : 'Open a conversation to use the browser.',
            onToggle: toggleBrowser,
          },
        ]
      : []),
    ...(simulatorView.available ? [{ id: 'simulator' as const, open: simulatorOpen, onToggle: toggleSimulator }] : []),
    ...(modelAvailable ? [{ id: 'model' as const, open: modelOpen, onToggle: toggleModel }] : []),
    ...(capabilities.desktopChat
      ? [{ id: 'studio' as const, open: studioOpen, onToggle: () => setStudioOpen(open => !open) }]
      : []),
  ];

  // Re-read when a reply ends anywhere, which is the only moment this window knows the balance
  // moved. See useAccountCredits for why it is not polled.
  const credits = useAccountCredits(conversation.settledTurns);

  /**
   * Whether this conversation has a turn open, for the composer's controls.
   *
   * `conversation.streaming` is what THIS window knows of, from the stream or from main's live
   * copy when the conversation was opened, and it can lag main by one round trip either way.
   * The sidebar's status is main's own answer for every session at once, so it covers that gap. 'needs-action' counts: a turn parked
   * at the approval gate is still a turn, and the next message still queues behind it. A worker
   * waiting on a decision is the exception: its turn has ended, so typing there sends at once.
   */
  const sessionStatus = activeId ? statuses.get(activeId) : undefined;
  const awaitingDecision = pendingDecisionOf(activeSummary?.workerTask) !== undefined;
  const unreadReply = !!activeId && unreadReplies.has(activeId);
  const turnOpen =
    conversation.streaming ||
    sessionStatus === 'processing' ||
    (sessionStatus === 'needs-action' && !awaitingDecision && !unreadReply);
  const plan = useMemo(() => activeTodos(conversation.messages, turnOpen), [conversation.messages, turnOpen]);
  const sentPrompts = useMemo(() => promptHistory(conversation.messages), [conversation.messages]);

  const workspaceChanges = useWorkspaceChanges(
    screen === 'conversation' ? ipcSessionId : null,
    conversation.session?.project,
    conversation.settledTurns
  );
  // A dismissed bar reports no binding, but the PR is still this session's, and offering to open
  // a second one for the same branch would be wrong. The sidebar summary covers the moment before
  // the bar's state arrives on a switch, except for a dismissed bar, which has no summary.
  const hasPullRequest =
    !!pullRequest?.binding || !!pullRequest?.dismissed || (!!activeId && prSummaries.has(activeId));
  const spawned = useMemo(() => spawnedSessions(sessions, statuses, activeId), [sessions, statuses, activeId]);
  // States only: the activity stream is subscribed inside OrchestratorSurface, while orchestrating.
  const spawnedStates = useMemo(
    () => agentStates(sessions, statuses, activeId, backgroundJobs),
    [sessions, statuses, activeId, backgroundJobs]
  );
  const orchestrationSession =
    sessionDraft.session && sessionDraft.session.id === conversation.session?.id ? conversation.session : activeSummary;
  // The view is remembered per sidebar group, so a Claude Code worktree shares its repository's choice. Only
  // the active session's project counts: a Code draft can briefly stand in for another session.
  const orchestrationProject = orchestrationSession?.id === activeId ? orchestrationSession.project : undefined;
  // Keyed like the sidebar group: the same directory on two hosts is two projects. A local key
  // is the bare directory, as before, so saved prefs carry over.
  const orchestratorPrefs = useOrchestratorPrefs(
    activeId,
    orchestrationProject && projectKeyOf(activeHost, orchestrationProject)
  );
  const { setDockOpen, setLayout: setOrchestratorLayout, setSurface: setOrchestratorSurface } = orchestratorPrefs;
  // A Code session can orchestrate before it has any agents; a Chat session only shows its agents.
  // One at the depth cap, or on a model sent no tools, could start none: main ignores its flag
  // there (orchestratesAgents, toolsSupported) and so does this.
  const orchestrateCapable =
    !!orchestrationSession?.project &&
    canSpawnDeeper(orchestrationSession) &&
    modelSupportsTools(orchestrationSession.model, findModelOption(catalog.models, orchestrationSession.model));
  const delegating = orchestrationSession?.orchestrate === true;
  const hasAgents = spawnedStates.length > 0;
  const hasArchivedAgents = useMemo(
    () => activeId !== null && archivedAgentsOf(sessions, activeId).length > 0,
    [sessions, activeId]
  );
  const agentsSurfaceAvailable = isAgentsSurfaceAvailable({
    session: orchestrationSession,
    hasAgents,
    hasArchivedAgents,
  });
  const orchestrating = orchestratorPrefs.surface === 'orchestrate' && agentsSurfaceAvailable;
  // Presenter mode redacts the stage (orchestrator/presenter.ts). Around it, the header names the root as
  // "Orchestrator" without its project line, and the trays above the composer, which quote agents' questions
  // and messages, are replaced by a neutral count until it is off.
  const presentingStage = orchestrating && orchestratorPrefs.presenter;
  const { setOrchestrate } = conversation;
  const staleAgentsSurface = !settling && !agentsSurfaceAvailable && orchestratorPrefs.surface === 'orchestrate';
  useEffect(() => {
    if (staleAgentsSurface) setOrchestratorSurface('chat');
  }, [staleAgentsSurface, setOrchestratorSurface]);
  const showScenePicker =
    !opening &&
    !orchestrating &&
    agentsSurfaceAvailable &&
    orchestrateCapable &&
    delegating &&
    !hasAgents &&
    !turnOpen &&
    conversation.messages.length === 0;

  // Derived during render, not in an effect: a scene only plays its intro if introPlaying is
  // already true when it mounts, which is the same commit that enters orchestrate mode.
  const orchestrateEntry = orchestrating ? activeId : null;
  const [introEntry, setIntroEntry] = useState<string | null>(null);
  const [introPhase, setIntroPhase] = useState<IntroPhase>('off');
  if (orchestrateEntry !== introEntry) {
    setIntroEntry(orchestrateEntry);
    setIntroPhase(orchestrateEntry !== null && !readIntroSeen() ? 'playing' : 'off');
  }
  useEffect(() => {
    if (introPhase !== 'playing') return;
    const timer = window.setTimeout(() => {
      writeIntroSeen();
      setIntroPhase('shown');
    }, ORCHESTRATOR_INTRO_MS);
    return () => window.clearTimeout(timer);
    // introEntry too: a switch between two orchestrating sessions keeps the phase 'playing', and the
    // new session's intro still needs its full run.
  }, [introPhase, introEntry]);
  const orchestratorLayout = introPhase === 'off' ? orchestratorPrefs.layout : INTRO_LAYOUT;
  const orchestratorView = orchestratorLayout.panes[0].view;
  const stageCopy = useSceneStageCopy(orchestratorView);
  // The ambient settle and the in-scene conversation are a single scene's; a split stage has neither.
  const orchestratorSplit = orchestratorLayout.panes.length > 1;
  // A scene that answers in place asks its agents' questions in its own dialogue box (OrchestratorStage
  // inSceneDecisions), so the tray above the composer keeps only this conversation's own decisions while it is up.
  const agentDecisionsInScene =
    orchestrating &&
    !presentingStage &&
    !orchestratorSplit &&
    ORCHESTRATOR_VIEW_INFO[orchestratorView].scene?.inSceneDecisions === true &&
    !orchestratorPrefs.focus;
  const threadHost = useRef<HTMLDivElement | null>(null);
  const dockToggle = useRef<HTMLButtonElement | null>(null);
  const [conversationRequest, setConversationRequest] = useState(0);
  // Fill window: the stage takes the whole window, with the rail, sidebar, header, session panel, dock and
  // composer out of the way until Exit or Escape. Never settles: its own header is already minimal.
  const fillWindow = useFillWindow(orchestrating && activeId !== null && screen === 'conversation' && inSessionPlace);

  const closeDock = useCallback(() => {
    setDockOpen(false);
    const opener =
      dockToggle.current ??
      threadHost.current?.parentElement?.querySelector<HTMLButtonElement>('button[data-conversation-toggle]:enabled');
    opener?.focus();
  }, [setDockOpen]);
  const parentReport = useMemo(
    () => (conversation.session?.id === activeId ? latestQuestReport(conversation.messages) : undefined),
    [conversation.session?.id, activeId, conversation.messages]
  );
  const readParentReport = useCallback(
    (reportId: string) => {
      // The conversation is hidden while the window is filled, so reading it leaves fill window.
      fillWindow.setOn(false);
      setDockOpen(true);
      setConversationRequest(request => request + 1);
      // After the dock is shown again, or a hidden dock would scroll nothing into view.
      window.requestAnimationFrame(() => {
        const reply = reportReply(threadHost.current, reportId);
        if (!reply) return;
        reply.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        reply.setAttribute('data-report-highlight', '');
        window.setTimeout(() => reply.removeAttribute('data-report-highlight'), REPORT_HIGHLIGHT_MS);
      });
    },
    [setDockOpen, fillWindow.setOn]
  );
  const focusParentChat = useCallback(() => {
    fillWindow.setOn(false);
    setDockOpen(true);
    setConversationRequest(request => request + 1);
    setComposerFocus(request => request + 1);
  }, [setDockOpen, fillWindow.setOn]);

  // The ambient Tavern: after a quiet spell the dock and composer settle out and leave the scene.
  const ambient = useAmbientSettle({
    enabled:
      orchestratorPrefs.ambient &&
      orchestrating &&
      activeId !== null &&
      ORCHESTRATOR_VIEW_INFO[orchestratorView].ambient &&
      !orchestratorSplit &&
      !orchestratorPrefs.focus &&
      !fillWindow.on &&
      introPhase !== 'playing',
    // A reply streaming in is something to watch arrive, not to hide.
    held: () => conversation.streaming || ambientHeld(document),
    onSettledKey: event => {
      if (!isPrintableKey(event) || isEditable(event.target) || inSceneDialogue(event.target)) return;
      event.preventDefault();
      focusParentChat();
    },
  });
  const [ambientHint, setAmbientHint] = useState(false);
  useEffect(() => {
    if (!ambient.settled) {
      setAmbientHint(false);
      return;
    }
    if (readAmbientHintSeen()) return;
    writeAmbientHintSeen();
    setAmbientHint(true);
  }, [ambient.settled]);
  const { wake: wakeAmbient } = ambient;
  const stageAmbient = useMemo<StageAmbient>(
    () => ({
      settled: ambient.settled,
      wake: wakeAmbient,
      on: orchestratorPrefs.ambient,
      onToggle: orchestratorPrefs.setAmbient,
    }),
    [ambient.settled, wakeAmbient, orchestratorPrefs.ambient, orchestratorPrefs.setAmbient]
  );
  const stageFocus = useMemo(
    () => ({ on: orchestratorPrefs.focus, onToggle: orchestratorPrefs.setFocus }),
    [orchestratorPrefs.focus, orchestratorPrefs.setFocus]
  );
  const stagePresenter = useMemo(
    () => ({ on: orchestratorPrefs.presenter, onToggle: orchestratorPrefs.setPresenter }),
    [orchestratorPrefs.presenter, orchestratorPrefs.setPresenter]
  );
  const stageHideDoneBubbles = useMemo(
    () => ({ on: orchestratorPrefs.hideDoneBubbles, onToggle: orchestratorPrefs.setHideDoneBubbles }),
    [orchestratorPrefs.hideDoneBubbles, orchestratorPrefs.setHideDoneBubbles]
  );

  const parentReply = useMemo(() => {
    if (conversation.session?.id !== activeId) return undefined;
    const message = latestReply(conversation.messages, turnOpen);
    const snippet = message ? snippetOf(plainText(closingText(message))) : '';
    return message && snippet ? { id: message.id, snippet } : undefined;
  }, [conversation.session?.id, activeId, conversation.messages, turnOpen]);
  const { send: sendToConversation } = conversation;
  const conversationId = conversation.session?.id;
  const modelSessionId = modelEngine.sessionId;
  // Point-and-edit from the model pane, straight to its conversation like the innkeeper desk below.
  const sendModelEdit = useCallback(
    async (edit: PartEditTurn): Promise<boolean> => {
      if (!modelSessionId || modelSessionId !== conversationId) return false;
      // Decided before sending, as the composer does: a refused send hands its text back to the
      // composer, so retrying without the image would leave it there as well.
      const readsImages = modelOption?.supportsVision !== false;
      const closeup =
        edit.closeup && readsImages
          ? (
              await window.b4m.chat.addAttachments(
                activeHost,
                modelSessionId,
                [{ source: 'bytes', name: edit.closeup.name, mediaType: 'image/png', data: edit.closeup.bytes }],
                crypto.randomUUID()
              )
            ).attachments
          : [];
      return sendToConversation(edit.text, closeup, [edit.note(closeup.length > 0)]);
    },
    [sendToConversation, modelSessionId, conversationId, modelOption, activeHost]
  );
  const dockVisible = orchestratorPrefs.dockOpen && !ambient.settled && !fillWindow.on;
  // Reported by the thread; true where it cannot tell, so the pill never asks for nothing.
  const [compactRowInView, setCompactRowInView] = useState(true);
  const [latestRequest, setLatestRequest] = useState(0);
  const sendError = conversation.sendError;
  useEffect(() => {
    if (!sendError || screen !== 'conversation') return;
    if (orchestrating) {
      wakeAmbient();
      fillWindow.setOn(false);
      setDockOpen(true);
      setConversationRequest(request => request + 1);
    }
    setLatestRequest(request => request + 1);
  }, [sendError, screen, orchestrating, wakeAmbient, fillWindow.setOn, setDockOpen]);
  useEffect(() => {
    if (!persistedId || screen !== 'conversation' || (orchestrating && !dockVisible)) return;
    const acknowledge = () => markSessionViewed(persistedId);
    acknowledge();
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [persistedId, screen, unreadReply, orchestrating, dockVisible]);
  const toggleParentChat = () => {
    const agentDetailsOpen = threadHost.current?.parentElement?.querySelector('[data-agent-details-open="true"]');
    wakeAmbient();
    if (!dockVisible || agentDetailsOpen) focusParentChat();
    else closeDock();
  };
  const innkeeperDesk = useMemo<InnkeeperDesk>(
    () => ({
      reply: parentReply,
      onReadReply: id => {
        wakeAmbient();
        readParentReport(id);
      },
      conversationHidden: !dockVisible,
    }),
    [parentReply, wakeAmbient, readParentReport, dockVisible]
  );
  // The agent a clicked needs-you notice asked for; handed to its parent's stage once that is open.
  // Distinct from selectedAgentId below, which is the standing selection the stage and sidebar share.
  const [agentFocus, setAgentFocus] = useState<{ rootId: string; agentId: string } | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const rosterIds = useMemo(() => descendantIds(sessions, activeId), [sessions, activeId]);
  const viewerVisible = screen === 'conversation' && orchestrating && activeId !== null;
  const townOnScreen = inTown && screen === 'conversation';
  const townMounted = useTownMounted(townOnScreen);
  const [townMissing, setTownMissing] = useState(false);
  const townFocusCount = useRef(0);
  const showInTown = useCallback(
    (target: TownTarget, artifact?: ChatArtifactSummary) => {
      townFocusCount.current += 1;
      setTownFocus({ id: String(townFocusCount.current), target, artifact, account: studioAccountKey });
      setTownMissing(false);
      setScreen('conversation');
      setPlace('town');
    },
    [studioAccountKey]
  );
  const showArtifactInTown = useCallback(
    (summary: ChatArtifactSummary) => showInTown({ type: 'artifact', id: summary.id }, summary),
    [showInTown]
  );
  const offerTown = townSignedIn && townAvailability === 'available';
  const openTownTarget = conversation.session ? townTargetOf(conversation.session) : null;
  const onTownFocused = useCallback((found: boolean) => {
    setTownFocus(current => current && { ...current, answered: true });
    setTownMissing(!found);
  }, []);
  // Coming back later is not asking for it again.
  useEffect(() => {
    if (townOnScreen) return;
    setTownFocus(null);
    setTownMissing(false);
  }, [townOnScreen]);
  const shownInTown = townFocus?.account === studioAccountKey ? townFocus : null;
  const shownInTownId = shownInTown?.target.id;
  const townRoster = useMemo(
    () =>
      townMounted ? townSessions(sessions, statuses, backgroundJobs, orchestratorPrefs.presenter, shownInTownId) : [],
    [townMounted, sessions, statuses, backgroundJobs, orchestratorPrefs.presenter, shownInTownId]
  );
  const townChatList = useMemo(
    () => (townMounted ? townChats(sessions, orchestratorPrefs.presenter, shownInTownId) : []),
    [townMounted, sessions, orchestratorPrefs.presenter, shownInTownId]
  );
  const townLibrary = useTownArtifacts(
    auth?.status === 'signed-in' && !auth.reauthRequired ? studioAccountKey : null,
    townOnScreen,
    window.b4m.chat
  );
  const artifactInTown = shownInTown?.artifact;
  const townArtifactList = useMemo(
    () => (townMounted ? townArtifacts(townLibrary, sessions, orchestratorPrefs.presenter, artifactInTown) : []),
    [townMounted, townLibrary, sessions, orchestratorPrefs.presenter, artifactInTown]
  );
  const [artifactRequest, setArtifactRequest] = useState<{ account: string; summary: ChatArtifactSummary } | null>(
    null
  );
  const clearArtifactRequest = useCallback(() => setArtifactRequest(null), []);
  const openTownArtifact = (artifactId: string) => {
    const summary = [...townLibrary, ...(artifactInTown ? [artifactInTown] : [])].find(({ id }) => id === artifactId);
    if (!summary) return;
    setArtifactRequest({ account: studioAccountKey, summary });
    selectPlace('artifacts');
  };
  const [customizeTab, setCustomizeTab] = useState<CustomizeTab>('skills');
  /** The Town asked for this visit to Customize, so connecting there leads back to it. */
  const [customizeForTown, setCustomizeForTown] = useState(false);
  const openCustomize = (tab: CustomizeTab = 'skills', forTown = false) => {
    setCustomizeTab(tab);
    setCustomizeForTown(forTown);
    setScreen('customize');
  };
  const townAccount = useMemo(() => townUser(auth?.user), [auth?.user]);
  const selectionHost = viewerVisible ? activeId : null;
  const [previousSelectionHost, setPreviousSelectionHost] = useState(selectionHost);
  if (selectionHost !== previousSelectionHost) {
    setPreviousSelectionHost(selectionHost);
    setSelectedAgentId(null);
  }
  const selectedRosterId = viewerVisible && selectedAgentId && rosterIds.has(selectedAgentId) ? selectedAgentId : null;
  const selectSessionInSurface = useCallback(
    (sessionId: string) => {
      if (inSessionPlace && viewerVisible && rosterIds.has(sessionId)) {
        wakeAmbient();
        setSelectedAgentId(sessionId);
        markSessionViewed(sessionId);
        return;
      }
      setSelectedAgentId(null);
      const rootId = rootSessionOf(sessions, sessionId);
      // From outside its root, a descendant still opens in the scene that root was left on, as a
      // needs-you notice does (openNotice).
      if (
        screen === 'conversation' &&
        rootId !== sessionId &&
        readSurface(rootId) === 'orchestrate' &&
        descendantIds(sessions, rootId).has(sessionId)
      ) {
        selectSession(rootId);
        setAgentFocus({ rootId, agentId: sessionId });
        markSessionViewed(sessionId);
        return;
      }
      selectSession(sessionId);
    },
    [inSessionPlace, viewerVisible, rosterIds, wakeAmbient, selectSession, sessions, screen]
  );
  // A sidebar message hit opens its chat with the find bar on the query. Leaving for a third chat
  // before it loads drops the request, so it never fires on a later visit.
  const [pendingFind, setPendingFind] = useState<{
    sessionId: string;
    from: string | null;
    query: string;
    nonce: number;
  } | null>(null);
  if (pendingFind && activeId !== pendingFind.sessionId && activeId !== pendingFind.from) setPendingFind(null);
  const findNonce = useRef(0);
  const openMessageResult = useCallback(
    (sessionId: string, query: string) => {
      findNonce.current += 1;
      setPendingFind({ sessionId, from: activeId, query, nonce: findNonce.current });
      selectSessionInSurface(sessionId);
    },
    [activeId, selectSessionInSurface]
  );
  const clearPendingFind = useCallback(() => setPendingFind(null), []);
  const openNotice = ({ sessionId, rootId }: AttentionOpenEvent) => {
    // A notice outlives its session in the OS notification centre; a deleted one has nothing to open.
    if (!sessions.some(session => session.id === rootId)) return;
    // The session itself asking keeps whichever view it was on; only an agent's notice opens the stage.
    if (sessionId !== rootId) {
      if (rootId === activeId) setOrchestratorSurface('orchestrate');
      else writeSurface(rootId, 'orchestrate');
    }
    selectSession(rootId);
    if (sessionId !== rootId) setAgentFocus({ rootId, agentId: sessionId });
    // The dock is a global preference, so a plain session's notice must not reopen one the user hid.
    else if (alertableSessions(sessions, 'agents').has(rootId)) setDockOpen(true);
  };
  // Only the conversation screen shows the session asking; Artifacts, Models and the rest hide it.
  useNeedsYouAlerts(
    sessions,
    statuses,
    statusesLoaded,
    openNotice,
    screen === 'conversation' ? activeId : null,
    unreadReplies
  );
  const clearAgentFocus = useCallback(() => setAgentFocus(null), []);
  const changeOrchestratorLayout = useCallback(
    (layout: OrchestratorLayout) => {
      setIntroPhase('off');
      setOrchestratorLayout(layout);
    },
    [setOrchestratorLayout]
  );
  const pickScene = (scene: PickableScene) => {
    // The first-run intro forces Tavern, so bypass it when the user picks another scene.
    if (scene !== 'tavern') writeIntroSeen();
    fillWindow.setOn(false);
    setComposerFocus(request => request + 1);
    changeOrchestratorLayout(singlePaneLayout(scene));
    setOrchestratorSurface('orchestrate');
  };
  const missionControl = useMissionControlActions({
    activeId,
    activeHasAgents: hasAgents,
    layout: orchestratorPrefs.layout,
    onLayoutChange: changeOrchestratorLayout,
    setActiveSurface: setOrchestratorSurface,
    selectSession,
  });

  const agentActions = useMemo<AgentActions>(
    () => ({
      open: selectSession,
      stop: sessionId => hostChat.stopReply(sessionId),
      archive: sessionId => {
        const session = sessions.find(candidate => candidate.id === sessionId);
        if (session) void toggleArchived(session);
      },
    }),
    [selectSession, sessions, toggleArchived]
  );
  const paneSessions = useMemo(
    () => ({ sessions, statuses, prSummaries, preparing, unreadReplies }),
    [sessions, statuses, prSummaries, preparing, unreadReplies]
  );
  const initialCodeSetup = conversation.session?.mode === 'code' && conversation.messages.length === 0;

  /**
   * The session panel: a Code session with a folder after its first message. Until then the same
   * controls are centered in the empty transcript. A loop also makes the panel available in Chat.
   *
   * Docked (`beside` or `push`, see sessionPanelLayout) while the region has room, and then its open
   * flag is remembered; on a narrower region it folds into the header button and opens as an overlay,
   * which is never left open across conversations, launches or a resize.
   */
  // A draft's first send shows its prompt before the session exists, but the session controls stay in
  // their setup posture until the real session takes over the pane.
  const settingUp = initialCodeSetup || sessionDraft.busy;
  const panelProject =
    !opening && !settingUp && conversation.session?.mode === 'code' ? conversation.session.project : undefined;
  const panelAvailable = !!panelProject || (!opening && !!loop);
  const orchestratorShown = orchestrating && activeId !== null;
  const composerPlaceholder =
    orchestratorShown && orchestrateCapable && !hasAgents && !hasArchivedAgents
      ? !orchestratorSplit && ORCHESTRATOR_VIEW_INFO[orchestratorView].scene?.host
        ? stageCopy.empty
        : 'No agents yet. Describe the work and it will be split across agents.'
      : conversation.session?.mode === 'code'
        ? 'Describe a task or ask a question'
        : temporaryChat
          ? 'Send a temporary message...'
          : 'Send a message...';
  const panelLayout = sessionPanelLayout(threadRegionWidth, { centeredColumn: !orchestratorShown });
  const panelDocked = panelLayout !== 'overlay';
  const panelShown = panelAvailable && (panelDocked ? panelPrefs.open : panelPopoverOpen);
  const panelDrawn = panelShown && !fillWindow.on;
  const panelSpace = panelDrawn && panelLayout === 'push' ? SESSION_PANEL_SPACE : 0;
  // Unmeasured reads as too narrow, the reverse of the panel: a rail drawn before the width is
  // known could overhang the sidebar for a frame, where the footer it falls back to cannot.
  // A pushing panel's reserved space narrows the scroller; the orchestrator's thread dock is narrower still.
  const statsRailFits =
    !orchestratorShown && railFitsBesideThread(threadRegionWidth === null ? null : threadRegionWidth - panelSpace);
  const statsRailOn = useReplyStatsPrefs().rail;
  const bindingErrorHidden =
    !!panelProject && !!conversation.project.error && (!panelShown || panelPrefs.collapsed.has('environment'));
  const showSessionChips =
    conversation.session?.mode === 'code' && !settingUp && (!conversation.session.project || bindingErrorHidden);

  // Agent View's opt-in hidden composer. Any composer focus request (Message, /, a talk action) brings it
  // back; Esc in an empty composer or a session switch tucks it again at the current request count.
  // Anything in the composer region that waits on the user keeps it shown, since nothing on the stage signals
  // it: a held relay, a decision, a pending spawn suggestion, an error or notice. Must match what the region renders.
  const composerRegionDecisions = agentDecisionsInScene
    ? taskDecisions.filter(entry => entry.sessionId === persistedId)
    : taskDecisions;
  const composerRegionAsks =
    heldRelays.held.length > 0 ||
    decisionsFor(persistedId, composerRegionDecisions).length > 0 ||
    (!presentingStage && spawnSuggestions.suggestions.some(suggestion => suggestion.status === 'pending')) ||
    !!openError ||
    !!conversation.notice ||
    !!conversation.commandProgress ||
    showSessionChips ||
    !!addFolderAlerts[activeId ?? NO_CHAT] ||
    !!(defaultsReadError && defaultsSessionId) ||
    !!codeError ||
    sideChatError?.sessionId === activeId;
  const [composerTuck, setComposerTuck] = useState({ sessionId: activeId, at: composerFocus });
  if (composerTuck.sessionId !== activeId) setComposerTuck({ sessionId: activeId, at: composerFocus });
  const composerTucked =
    orchestrating &&
    orchestratorPrefs.hideComposer &&
    !composerRegionAsks &&
    (composerTuck.sessionId !== activeId || composerFocus === composerTuck.at);
  const tuckComposer = useCallback(
    () => setComposerTuck({ sessionId: activeId, at: composerFocus }),
    [activeId, composerFocus]
  );
  const revealComposer = useCallback(() => setComposerFocus(request => request + 1), []);
  const setHideComposer = orchestratorPrefs.setHideComposer;
  const stageComposer = useMemo(
    () => ({
      hide: orchestratorPrefs.hideComposer,
      onToggleHide: (on: boolean) => {
        setHideComposer(on);
        tuckComposer();
      },
      tucked: composerTucked,
      onReveal: revealComposer,
      canTuck: !composerRegionAsks,
      onToggleShown: () => {
        if (composerTucked) return revealComposer();
        if (!orchestratorPrefs.hideComposer) setHideComposer(true);
        tuckComposer();
      },
    }),
    [orchestratorPrefs.hideComposer, setHideComposer, tuckComposer, composerTucked, revealComposer, composerRegionAsks]
  );
  useEffect(() => {
    if (!composerTucked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented || !isPrintableKey(event)) return;
      if (isEditable(event.target) || inSceneDialogue(event.target)) return;
      if (event.target instanceof Element && event.target.closest('[role="menu"], [role="listbox"], [role="dialog"]'))
        return;
      event.preventDefault();
      revealComposer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [composerTucked, revealComposer]);

  const { toggleOpen: togglePanelOpen } = panelPrefs;
  const togglePanel = useCallback(() => {
    if (panelDocked) togglePanelOpen();
    else setPanelPopoverOpen(current => !current);
  }, [panelDocked, togglePanelOpen]);
  const closePanelPopover = useCallback(() => setPanelPopoverOpen(false), []);
  useEffect(() => setPanelPopoverOpen(false), [activeId, panelDocked, screen]);

  const settledReply = useMemo(() => latestReply(conversation.messages), [conversation.messages]);
  const hasReply = settledReply !== null;
  const promptCache = settledReply?.promptCache;
  const composerUsage: ComposerUsage = useMemo(() => {
    const reply = latestReply(conversation.messages, turnOpen);
    // The figure ChatService.autoCompact decides on, so red means the same thing on both sides.
    const local = !!conversation.session?.model && isLocalModel(conversation.session.model);
    const snapshot =
      reply?.contextSnapshot && reply.contextSnapshot.model === conversation.session?.model
        ? reply.contextSnapshot
        : null;
    const modelWindow = (local ? snapshot?.modelWindow : modelOption?.contextWindow) ?? null;
    return {
      contextTokens:
        reply?.contextSnapshot && reply.contextSnapshot.model !== conversation.session?.model
          ? null
          : occupiedTokens(conversation.messages, turnOpen, local),
      contextSnapshot: snapshot,
      contextLimit: modelWindow ? effectiveContextLimit(modelWindow) : null,
      modelWindow,
      credits: credits.balance,
      monthlyAllowance: credits.monthlyAllowance,
      ...(credits.error ? { creditsError: credits.error } : {}),
      lastTurn: reply?.usage ?? null,
    };
  }, [
    conversation.messages,
    conversation.session?.model,
    turnOpen,
    modelOption?.contextWindow,
    credits.balance,
    credits.monthlyAllowance,
    credits.error,
  ]);

  // What the turn in flight is doing, read off the reply being streamed into the thread. Only
  // the last message can be that reply, so nothing earlier is consulted.
  const inFlight = conversation.messages[conversation.messages.length - 1];
  const liveText = inFlight ? (roundsOf(inFlight).at(-1)?.text ?? '') : '';
  // The same parse the thread draws from, which is what lets the line speak for the two things
  // the thread leaves out: the code presentReply hides, and the reasoning it never draws.
  const activity = describeActivity(
    inFlight?.toolCalls ?? [],
    writingProse(inFlight),
    presentReply(liveText, true).pending,
    conversation.turn?.reasoning,
    conversation.phase
  );

  /**
   * What the composer says while it will not take a keystroke. It has to name the step that is
   * actually open: there is no conversation to "pick" on a fresh install, so the old copy sent
   * the user looking for a list that says "No Code sessions yet." The button in the empty pane
   * is the step, and this points at it.
   */
  const disabledPlaceholder = settling
    ? ''
    : openFailed
      ? hostBlock.reason
        ? 'Read-only until its host is connected'
        : 'This conversation could not be opened'
      : creatingCode || sessionDraft.busy
        ? 'Starting a session...'
        : mode === 'code'
          ? 'Start a Code session to type here'
          : 'Start a conversation to type here';

  const setQuote = useCallback((sessionId: string, quote: string | null) => {
    setQuotes(current => {
      const { [sessionId]: _dropped, ...rest } = current;
      return quote ? { ...rest, [sessionId]: quote } : rest;
    });
  }, []);

  const onReplyToSelection = useCallback(
    (text: string) => {
      if (!activeId) return;
      setQuote(activeId, clampQuote(text));
      setComposerFocus(request => request + 1);
    },
    [activeId, setQuote]
  );

  const continueAsLocalCopy = conversation.continueAsLocalCopy;
  const keepConversationSynced = conversation.keepSynced;
  const restoreAttachments = draft.restore;
  const returnedTurn = conversation.returned;
  // Keyed on the batch id: the restore function changes with the conversation, and a batch must
  // not land a second time in whichever conversation is open by then.
  const restoredBatch = useRef<number | null>(null);
  useEffect(() => {
    if (!returnedTurn?.attachments || restoredBatch.current === returnedTurn.id) return;
    restoredBatch.current = returnedTurn.id;
    restoreAttachments(returnedTurn.attachments);
  }, [returnedTurn, restoreAttachments]);
  const keepSynced = useCallback(
    () => restoreAttachments(keepConversationSynced()),
    [keepConversationSynced, restoreAttachments]
  );
  // Resolves to why the copy could not be made, which the dialog shows; null once it is open.
  const openLocalCopy = useCallback(async (): Promise<string | null> => {
    const origin = activeId;
    const copy = await continueAsLocalCopy();
    if (!copy.ok) return copy.error;
    // Reread before opening it: the shell reselects away from an open session the list lacks.
    await reload();
    if (activeIdRef.current !== origin) return null;
    setScreen('conversation');
    setActiveId(copy.session.id);
    setComposerFocus(request => request + 1);
    return null;
  }, [activeId, continueAsLocalCopy, reload]);

  const onSideChatFromSelection = useCallback(
    async (text: string) => {
      if (!activeId) return;
      const origin = activeId;
      setSideChatError(null);
      const result = await window.b4m.chat.startSideChat({ sessionId: activeId, selection: text });
      if (activeIdRef.current !== origin) return;
      if (!result.ok) {
        setSideChatError({ sessionId: activeId, error: result.error });
        return;
      }
      // Reread before opening it: the shell reselects away from an open session the list lacks.
      await reload();
      if (activeIdRef.current !== origin) return;
      if (isSessionPlace(result.session.mode)) setMode(result.session.mode);
      setScreen('conversation');
      setActiveId(result.session.id);
      setComposerFocus(request => request + 1);
    },
    [activeId, reload]
  );

  const onSend = useCallback(
    async (typed: string) => {
      const quote = activeId ? quotes[activeId] : undefined;
      const text = quote ? quotedMessage(quote, typed) : typed;
      if (activeId && quote) setQuote(activeId, null);
      const attached = draft.attachments;
      // Cleared before the await so the row does not sit under the composer while the turn is
      // accepted; a rejected turn hands its text and files back through `returned`.
      if (!draftActive) draft.clear();
      const accepted = await conversation.send(
        text,
        attached,
        undefined,
        () => {
          if (activeIdRef.current === activeId) setLatestRequest(request => request + 1);
        },
        typed.trim()
      );
      if (accepted && linkedWebChat && attached.length > 0) markWebUploadNoticeSeen();
      if (!accepted && draftActive && activeIdRef.current === activeId) fillComposer(typed);
      // Main knows something this window did not: reread so the banner and Send gate catch up.
      if (!accepted && localMode) void catalog.reload();
    },
    [activeId, quotes, setQuote, conversation, draft, localMode, catalog, draftActive, fillComposer, linkedWebChat]
  );

  /**
   * Re-read the session list whenever the set of busy sessions changes.
   *
   * The agent can now CREATE conversations, and it does so in main with no IPC call from here
   * to hang a refresh off. A spawned session starts replying the moment it exists, so its
   * status push is the first thing this window hears about it - and without this the row would
   * not appear until something else happened to reload the list.
   */
  useEffect(() => {
    void reload();
  }, [reload, statuses]);

  // Open the most recent conversation of the current mode, so the app lands somewhere useful
  // rather than on an empty pane and switching mode does not leave a session open that the
  // sidebar no longer lists. Only reselects when the open one is not in this mode; past that,
  // the user's choice stands.
  useEffect(() => {
    if (settling) return;
    if (draftActive && sessionDraft.session?.mode === mode && screen === 'conversation') return;
    // A temporary chat is always a Chat, so it stays open only in the Chat place; elsewhere it counts as left.
    if (temporaryOpen && mode === 'chat') return;
    const open = sessions.find(session => session.id === activeId);
    if (open?.mode === mode) return;
    // A live Claude Code CLI session is always the newest import; landing on it would select a
    // row hidden in the shut "Imported from Claude" section instead of the user's own work.
    const candidate = (session: ChatSessionSummary) =>
      session.mode === mode && (importedInline || !isUntouchedImport(session));
    setActiveId(sessions.find(candidate)?.id ?? null);
  }, [
    settling,
    activeId,
    sessions,
    mode,
    importedInline,
    draftActive,
    sessionDraft.session?.mode,
    screen,
    temporaryOpen,
  ]);

  // The last session open in each session place, so returning to Chat or Code lands where the
  // user left it rather than on the most recent row. Stored with the place itself; see places.ts.
  const placeItems = useRef<{ chat?: string; code?: string }>({ chat: placeMemory?.chat, code: placeMemory?.code });
  const activeSessionMode = sessions.find(session => session.id === activeId)?.mode;
  useEffect(() => {
    if (activeId && activeSessionMode && isSessionPlace(activeSessionMode))
      placeItems.current[activeSessionMode] = activeId;
    writePlaceMemory({
      place,
      ...placeItems.current,
      studio: studioArea,
      ...(studioSession.sessionId ? { studioSession: studioSession.sessionId } : {}),
    });
  }, [place, activeId, activeSessionMode, studioArea, studioSession.sessionId]);

  const selectPlace = useCallback(
    (next: Place) => {
      setScreen('conversation');
      setPlace(next);
      if (!isSessionPlace(next)) return;
      setModeOnly(next);
      if (activeSessionMode === next) return;
      // Left unset, the reselect effect above opens the place's most recent session instead.
      const rememberedId = placeItems.current[next];
      const target = sessions.find(
        session => session.id === rememberedId && session.mode === next && !session.archived
      );
      if (target) setActiveId(target.id);
    },
    [sessions, activeSessionMode]
  );
  usePlaceShortcuts({
    onPlace: next => {
      if (!isOptionalPlace(next) || optionalPlaces.includes(next)) selectPlace(next);
    },
    onToggleSidebar: () => setCollapsed(current => !current),
  });

  /**
   * A rail click also drives the sidebar, so a collapsed one is always a click away: any icon
   * reopens it, and the active place's icon hides it again. The digit shortcuts only switch place.
   */
  const selectPlaceFromRail = (next: Place) => {
    if (!placeHasSidebar(next)) {
      selectPlace(next);
      return;
    }
    if (collapsed) {
      setCollapsed(false);
      selectPlace(next);
      return;
    }
    if (next === place && screen === 'conversation') {
      setCollapsed(true);
      return;
    }
    selectPlace(next);
  };
  const customizeAttention = useCustomizeAttention();

  /** First-run and explicit New share the renderer-only draft lifecycle. */
  const startSession = useCallback(
    (placement?: SessionPlacement) => {
      clearCodeError();
      return sessionDraft.start(mode, {}, placement);
    },
    [mode, sessionDraft.start, clearCodeError]
  );

  /**
   * New, from the sidebar: it makes a session, opens it, and opens nothing else.
   *
   * It deliberately does not follow the open session into its section. What it makes would then
   * depend on which row happens to be selected, which nothing on the button shows, and a user
   * who wanted a loose session would have to move it back out.
   */
  const onCreate = useCallback(() => {
    setScreen('conversation');
    markSessionStart('new');
    const created = startSession();
    if (created) setActiveId(created);
    setComposerFocus(request => request + 1);
  }, [startSession, markSessionStart]);
  const startDraft = sessionDraft.start;
  const onNewChatInProject = useCallback(
    (projectId: string) => {
      setScreen('conversation');
      markSessionStart('new');
      clearCodeError();
      const created = startDraft('chat', {}, undefined, LOCAL_HOST_ID, projectId);
      if (created) setActiveId(created);
      setComposerFocus(request => request + 1);
    },
    [startDraft, markSessionStart, clearCodeError]
  );
  const sidebarProjects = useMemo<SidebarWebProjects | undefined>(() => {
    if (!projectsOn || webProjectsState.status === 'off') return undefined;
    const api = window.b4m.webProjects;
    return {
      state: webProjectsState,
      onRetry: () => void api.refresh(),
      onCreate: (name, sessionId) => api.create({ name, ...(sessionId ? { sessionId } : {}) }),
      onAdd: (sessionId, projectId) => api.add({ sessionId, projectId }),
      onRemove: (sessionId, projectId) => api.remove({ sessionId, projectId }),
      onNewChat: onNewChatInProject,
      onOpenOnWeb: projectId => void api.openOnWeb(projectId),
    };
  }, [projectsOn, webProjectsState, onNewChatInProject]);
  // The open chat's project, from the project's own session list: a draft started from a project
  // shows it before its first send, which adds it there.
  const headerProject = useMemo(() => {
    if (webProjectsState.status !== 'ready' || !projectsOn) return undefined;
    const { projects } = webProjectsState;
    if (draftActive) return projects.find(project => project.id === sessionDraft.webProjectId);
    const notebookId = activeSummary ? webNotebookIdOf(activeSummary) : undefined;
    return notebookId ? projectByNotebook(projects).get(notebookId) : undefined;
  }, [webProjectsState, projectsOn, draftActive, sessionDraft.webProjectId, activeSummary]);
  // The app menu's New Chat (Cmd+N), once the last conversation is restored.
  useNewChatRequests(onCreate, !settling);

  const shareFolderTo = conversation.addContextDirectoryTo;
  const addingFolder = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const shareInto = useCallback(async (chatId: string, share: () => Promise<string | undefined>) => {
    try {
      const warning = await share();
      if (warning) setAddFolderAlerts(current => ({ ...current, [chatId]: { text: warning, color: 'warning' } }));
    } catch (error) {
      setAddFolderAlerts(current => ({
        ...current,
        [chatId]: failure('Desktop could not share the folder, so the folder was not added', error),
      }));
    }
  }, []);
  const addFolder = useCallback(async () => {
    clearAddFolderAlert(activeId ?? NO_CHAT);
    if (draftActive) {
      await conversation.project.addContextDirectory();
      return;
    }
    if (activeId) {
      await shareInto(activeId, () => shareFolderTo(activeId));
      return;
    }
    if (addingFolder.current) return;
    addingFolder.current = true;
    try {
      const path = await window.b4m.chat.pickProjectDirectory();
      if (!path || modeRef.current !== 'chat' || activeIdRef.current) return;
      setActiveId(sessionDraft.start('chat'));
      await sessionDraft.share(path);
    } catch (error) {
      if (activeIdRef.current || modeRef.current !== 'chat') return;
      setAddFolderAlerts(current => ({
        ...current,
        [NO_CHAT]: failure('Desktop could not add the folder', error),
      }));
    } finally {
      addingFolder.current = false;
    }
  }, [
    activeId,
    shareFolderTo,
    shareInto,
    clearAddFolderAlert,
    draftActive,
    conversation.project,
    sessionDraft.start,
    sessionDraft.share,
  ]);
  // A failure from before any chat existed retires when a chat opens or the mode switches; the rest stay with their chat.
  useEffect(() => {
    clearAddFolderAlert(NO_CHAT);
  }, [mode, clearAddFolderAlert]);
  useEffect(() => {
    if (activeId) clearAddFolderAlert(NO_CHAT);
  }, [activeId, clearAddFolderAlert]);
  const addFolderAlert = addFolderAlerts[activeId ?? NO_CHAT];

  /** "Use in chat" on the Models screen: a new Chat conversation already on that model. */
  const [chatOnError, setChatOnError] = useState<string | null>(null);
  useEffect(() => {
    if (screen !== 'models') setChatOnError(null);
  }, [screen]);
  const startingChatOn = useRef(false);
  const startChatOn = useCallback(
    async (modelId: string) => {
      if (startingChatOn.current) return;
      startingChatOn.current = true;
      setChatOnError(null);
      try {
        markSessionStart('new');
        const created = sessionDraft.start('chat');
        await sessionDraft.patch({ model: modelId });
        setMode('chat');
        setActiveId(created);
        setScreen('conversation');
      } catch (error) {
        setChatOnError(
          `Desktop could not start a conversation: ${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        startingChatOn.current = false;
      }
    },
    [sessionDraft.start, sessionDraft.patch, markSessionStart]
  );
  /**
   * "Open in chat" from the Artifacts place. A desktop artifact made in a session this app still
   * lists reopens that session. Anything else (a web artifact, or a session since deleted) starts
   * a new Chat with the artifact's body attached to the composer as a text file, ready to ask about.
   * The attachment waits in `pendingArtifactAttachment` until the new draft is the active session,
   * because the attachment draft is bound to whichever session is active when `add` runs.
   */
  const [pendingArtifactAttachment, setPendingArtifactAttachment] = useState<{
    sessionId: string;
    artifact: ChatArtifactView;
  } | null>(null);
  const openArtifactInChat = useCallback(
    (artifact: ChatArtifactView, summary: ChatArtifactSummary) => {
      const origin = summary.desktopSessionId
        ? sessions.find(session => session.id === summary.desktopSessionId && !session.archived)
        : undefined;
      if (origin) {
        selectSession(origin.id);
        return;
      }
      markSessionStart('new');
      const created = sessionDraft.start('chat');
      setMode('chat');
      setActiveId(created);
      setScreen('conversation');
      setPendingArtifactAttachment({ sessionId: created, artifact });
      setComposerFocus(request => request + 1);
    },
    [sessions, selectSession, markSessionStart, sessionDraft.start, setMode]
  );
  /** Direct in the Productions editor: the editor shows the directed chat beside it; this sends its first turn. */
  const sendDirectedTurn = useCallback(
    async (sessionId: string, prompt?: string) => {
      await reload();
      if (!prompt) return;
      const sent = await hostChat.sendMessage({ sessionId, text: prompt });
      if (!sent.ok) throw new Error(sent.error);
    },
    [reload]
  );
  const openDirectedInChat = useCallback(
    (sessionId: string) => {
      setScreen('conversation');
      setMode('chat');
      setActiveId(sessionId);
      markSessionViewed(sessionId);
    },
    [setMode]
  );
  useEffect(() => {
    if (!pendingArtifactAttachment || pendingArtifactAttachment.sessionId !== activeId) return;
    setPendingArtifactAttachment(null);
    void draft.add([{ source: 'bytes', ...artifactAttachment(pendingArtifactAttachment.artifact) }]);
  }, [pendingArtifactAttachment, activeId, draft]);

  /** The catalog's own entry for an installed model, so the conversation routes to the server it runs on. */
  const modelWith = useCallback(
    (serverId: string, name: string) => {
      const wanted = name.toLowerCase();
      return (
        catalog.models.find(
          model =>
            isLocalBackend(model) &&
            (!model.unavailable || model.pending) &&
            (model.server?.id ?? LOCAL_SERVER_ID) === serverId &&
            model.name.toLowerCase() === wanted
        ) ?? null
      );
    },
    [catalog.models]
  );
  const chatWith = useCallback(
    (serverId: string, name: string) => {
      const option = modelWith(serverId, name);
      return option ? () => void startChatOn(option.id) : null;
    },
    [modelWith, startChatOn]
  );

  /**
   * New, from a user section's header or menu: the same session New makes, but in that section
   * from the moment main mints its id - see CreateSessionRequest.
   */
  const onCreateInSection = useCallback(
    (sectionId: string) => {
      setScreen('conversation');
      const created = startSession({
        sectionId,
        placed: adoptSections,
        failed: reportPlacementFailure,
      });
      if (created) setActiveId(created);
    },
    [startSession, adoptSections, reportPlacementFailure]
  );

  /** Seed a usable draft once per mode, never a persisted sidebar row. */
  const arrived = useRef(new Set<ChatSessionMode>());
  useEffect(() => {
    const empty = !sessions.some(session => session.mode === mode);
    if (!seedOnArrival(arrived.current, { loading: settling, mode, hasSessionInMode: !empty })) return;
    if (!activeId && screen === 'conversation') setActiveId(sessionDraft.start(mode));
  }, [settling, sessions, mode, activeId, screen, sessionDraft.start]);

  /**
   * Another session in the same project, from the group header's "+".
   *
   * The folder is what defines the group, so it carries across and the dialog stays shut.
   * Nothing else does - see newSessionInProject for why the branch is left for the user to
   * pick on the new session. The worktree toggle follows the user's default, and git is only
   * asked whether the folder can hold one when that default is on.
   */
  const onCreateInProject = useCallback(
    async (hostId: string, directory: string) => {
      const sibling = projectForGroup(sessions, hostId, directory);
      if (!sibling) return;
      clearCodeError();
      markSessionStart('project');
      // Before the screen switches, so the git calls never leave the previous session's
      // composer live under the new one's id.
      const inWorktree =
        worktreeByDefault() && canHoldWorktree(await hostChat.inspectProject(hostId, sibling.directory));
      setScreen('conversation');
      setMode('code');
      setActiveId(sessionDraft.start('code', newSessionInProject(sibling, inWorktree), undefined, hostId));
      setComposerFocus(request => request + 1);
    },
    [sessions, sessionDraft.start, clearCodeError, markSessionStart]
  );

  /**
   * A fresh Code draft on `hostId`, opened and focused; with a `directory`, already in that
   * project, with the worktree toggle following the user's default as the group "+" does.
   */
  const startOnHost = useCallback(
    async (hostId: string, directory?: string) => {
      clearCodeError();
      markSessionStart('new');
      const inWorktree =
        directory !== undefined &&
        worktreeByDefault() &&
        canHoldWorktree(await hostChat.inspectProject(hostId, directory));
      setScreen('conversation');
      setMode('code');
      setActiveId(
        sessionDraft.start(
          'code',
          directory ? { directory, ...(inWorktree && { workspace: true }) } : {},
          undefined,
          hostId
        )
      );
      setComposerFocus(request => request + 1);
    },
    [sessionDraft.start, clearCodeError, markSessionStart]
  );

  const [deleteRequest, setDeleteRequest] = useState<{ id: string; keepWorktree?: boolean } | null>(null);
  const deleteSessionId = deleteRequest?.id;
  const pendingDeletions = useRef(new Set<string>());
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const deletingCount = deletingIds.size;
  const deletingActiveSession = activeId !== null && deletingIds.has(activeId);
  const [deleteFailures, setDeleteFailures] = useState<{ id: string; title: string; message: string }[]>([]);
  const deleteFailure = deleteFailures[0];
  const deleteTarget = useMemo(
    () => (deleteSessionId ? sessions.find(session => session.id === deleteSessionId) : undefined),
    [sessions, deleteSessionId]
  );
  const deleteCapabilities = useHostSessionCapabilities(deleteTarget ? summaryHostId(deleteTarget) : LOCAL_HOST_ID);
  const deleteNested = useMemo(
    () => (deleteSessionId ? nestedSessionsOf(sessions, deleteSessionId) : []),
    [sessions, deleteSessionId]
  );
  const onDelete = useCallback(
    (
      sessionId: string,
      removeWorktree: boolean,
      nestedIds: readonly string[] = [],
      nestedWorktreeIds: readonly string[] = [],
      { quiet = false, allowDiscard = true }: { quiet?: boolean; allowDiscard?: boolean } = {}
    ): Promise<boolean> => {
      const ids = [sessionId, ...nestedIds];
      const pending = pendingDeletions.current;
      // Quiet for a batch, whose sidebar alert counts the failures instead.
      const reportFailure = (message: string) => {
        if (quiet) return;
        setDeleteFailures(current => [
          ...current,
          { id: sessionId, title: sessions.find(session => session.id === sessionId)?.title ?? '', message },
        ]);
      };
      if (ids.some(id => pending.has(id))) {
        reportFailure('One of these conversations is already being deleted.');
        return Promise.resolve(false);
      }
      for (const id of ids) pending.add(id);
      setDeletingIds(new Set(pending));

      const settle = (deleted: readonly string[]) => {
        for (const id of deleted) {
          clearAddFolderAlert(id);
          clearDefaultsReadFailure(id);
        }
        setActiveId(current => (current && deleted.includes(current) ? null : current));
      };
      return remove(sessionId, removeWorktree, nestedIds, nestedWorktreeIds, allowDiscard)
        .then(deleted => {
          settle(deleted);
          return true;
        })
        .catch((err: unknown) => {
          if (err instanceof Error && 'deleted' in err && Array.isArray(err.deleted)) settle(err.deleted);
          reportFailure(err instanceof Error ? err.message : 'Could not delete the conversation');
          return false;
        })
        .finally(() => {
          for (const id of ids) pending.delete(id);
          setDeletingIds(new Set(pending));
        });
    },
    [remove, clearAddFolderAlert, clearDefaultsReadFailure, sessions]
  );

  // Each id is deleted alone, so a selected parent's nested sessions move to the top level.
  const onDeleteMany = useCallback(
    async (requests: readonly BulkDeleteRequest[]) => {
      // An id already being deleted is skipped, not counted as a failure: its own delete settles it.
      const starting = requests.filter(({ id }) => !pendingDeletions.current.has(id));
      const deleteGroup = async (removeWorktree: boolean) => {
        const group = starting.filter(request => request.removeWorktree === removeWorktree);
        const results = await Promise.allSettled(
          group.map(({ id, allowDiscard = false }) =>
            onDelete(id, removeWorktree, [], [], { quiet: true, allowDiscard })
          )
        );
        return group.filter((_, index) => !isFulfilledTrue(results[index])).map(({ id }) => id);
      };
      // A shared checkout can only be removed after its other selected owners are deleted.
      const failed = await deleteGroup(false);
      return [...failed, ...(await deleteGroup(true))];
    },
    [onDelete]
  );

  const onArchiveMany = useCallback(
    async (targets: readonly ChatSessionSummary[], archive: boolean) => {
      const changing = targets.filter(session => !!session.archived !== archive);
      const results = await Promise.allSettled(changing.map(session => toggleArchived(session)));
      return changing.filter((_, index) => !isFulfilledTrue(results[index])).map(session => session.id);
    },
    [toggleArchived]
  );

  function openDeleteDialog(id: string, keepWorktree = false) {
    if (!pendingDeletions.current.has(id)) setDeleteRequest({ id, keepWorktree });
  }

  const origin = activeSummary?.origin ?? conversation.session?.origin;
  const taskOrigin = origin?.kind !== 'side-chat' ? origin : undefined;
  const thread = opening ? (
    <Box sx={{ flex: 1 }} data-testid="chat-thread-opening" />
  ) : (
    <VideoJobsContext.Provider value={videoJobs}>
      <WebLinkContext.Provider value={openInBrowserPane}>
        <ArtifactBrowserContext.Provider value={openArtifactInBrowserPane}>
          <SessionOpenerContext.Provider value={selectSessionInSurface}>
            {/* Keyed so an open menu can never carry an image into another conversation,
            should a switch ever skip the `opening` gate that unmounts this today. */}
            <ImageMenuProvider
              key={activeId ?? 'none'}
              onAttach={activeId && capabilities.attachments ? draft.attachImage : undefined}
            >
              {/* A path not found yet is asked again once a turn settles: replies name files before writing them.
              Keyed like the image menu: its answers and an open menu belong to one conversation's folders. */}
              <FilePathLinkProvider
                key={activeId ?? 'none'}
                sessionId={capabilities.desktopChat ? activeId : null}
                recheck={conversation.settledTurns}
                showFile={showFile}
                selectionEpoch={fileSelectionEpoch}
                onAttach={activeId && capabilities.attachments ? draft.attachFilePath : undefined}
              >
                <WebUploadsContext.Provider value={conversation.webUploads ?? NO_WEB_UPLOADS}>
                  <MessageThread
                    // Remounted per conversation, so its window and scroll start over and nothing it
                    // set going outlives the conversation it was for. Prefixed, as the session panel
                    // beside it is: two siblings sharing a key leave one of them mounted in the DOM
                    // after React drops it.
                    key={`thread-${activeId ?? 'none'}`}
                    messages={conversation.messages}
                    modelSwitches={modelSwitches}
                    findable
                    childSessions={paneSessions}
                    {...(taskOrigin && { seedPrompt: taskOrigin.seedPrompt })}
                    sessionId={activeId}
                    // What stands in for the transcript when there is no session to have one. It is the
                    // only control on screen that starts one from here, so it is a button and not a
                    // sentence pointing at the sidebar: the header above says what the state is, this
                    // says what to do about it, and the composer's placeholder names the same step.
                    noSession={
                      mode === 'code' ? (
                        <Stack spacing={1.5} alignItems="center">
                          <Typography level="body-sm" textColor="text.tertiary" data-testid="chat-thread-no-session">
                            Start a Code session to run a task here.
                          </Typography>
                          <Button
                            size="sm"
                            variant="soft"
                            loading={creatingCode}
                            onClick={() => void onCreate()}
                            data-testid="chat-start-session-btn"
                          >
                            New Code session
                          </Button>
                        </Stack>
                      ) : (
                        <BlankChatGreeting line="Start a conversation to chat, write, or create something new.">
                          <Button
                            size="sm"
                            variant="soft"
                            loading={creatingCode}
                            onClick={() => void onCreate()}
                            sx={{ mt: 2.5 }}
                            data-testid="chat-start-session-btn"
                          >
                            New conversation
                          </Button>
                        </BlankChatGreeting>
                      )
                    }
                    emptySession={
                      openFailed && hostBlock.reason ? (
                        <Typography level="body-sm" textColor="text.tertiary" data-testid="chat-thread-host-offline">
                          This conversation's messages show here once its host is connected again.
                        </Typography>
                      ) : initialCodeSetup ? (
                        <Box
                          sx={{ width: '100%', maxWidth: 420, minWidth: 0 }}
                          {...{ [EMPTY_STATE_ATTRIBUTE]: true }}
                          data-testid="chat-code-workspace-setup"
                        >
                          <Typography level="title-sm" sx={{ mb: 1.5 }}>
                            Set up this workspace
                          </Typography>
                          <SessionChips
                            layout="embedded"
                            project={conversation.session?.project ?? null}
                            {...(conversation.session?.grantedDirectories
                              ? { grantedDirectories: conversation.session.grantedDirectories }
                              : {})}
                            binding={conversation.project}
                            settledTurns={conversation.settledTurns}
                            inUse={groundingLocked}
                            preparing={conversation.preparing !== null}
                          />
                        </Box>
                      ) : blankChatId ? (
                        <BlankChat
                          sessionId={blankChatId}
                          tools={creationTools}
                          onPick={fillComposer}
                          syncsWithWeb={blankChatSyncsWithWeb}
                          temporary={temporaryChat}
                        />
                      ) : undefined
                    }
                    sendError={sendError}
                    // turnOpen, not `streaming`: a turn this window never saw start - after a reload, or
                    // one parked at the approval gate - is still running, and Continue must not be
                    // offered on top of it.
                    streaming={turnOpen}
                    onRespond={conversation.respondToApproval}
                    {...(capabilities.turnRevision && {
                      onContinue: () => void conversation.continueReply(),
                      onEditMessage: conversation.editMessage,
                      onRegenerate: () => void conversation.regenerate(),
                    })}
                    {...(capabilities.background && { onMove: background.moveToBackground })}
                    {...(ipcSessionId ? { onExportReply } : {})}
                    {...(capabilities.desktopChat && {
                      onReplyToSelection,
                      onSideChatFromSelection: (text: string) => void onSideChatFromSelection(text),
                    })}
                    status={conversation.turn && <TurnStatus turn={conversation.turn} activity={activity} />}
                    statsRail={statsRailFits && statsRailOn}
                    liveTurn={conversation.turn}
                    autoCompaction={conversation.autoCompaction}
                    onCompactStatusInView={setCompactRowInView}
                    scrollToLatest={latestRequest}
                    openFind={pendingFind?.sessionId === activeId ? pendingFind : null}
                    onFindConsumed={clearPendingFind}
                    queuedMessages={
                      conversation.queued.length > 0 && (
                        <QueuedMessageList
                          messages={conversation.queued}
                          onCancel={conversation.cancelQueued}
                          onSendNow={conversation.sendQueuedNow}
                          canSendNow={turnOpen}
                          showHint
                        />
                      )
                    }
                    // At the foot of the thread rather than above the composer: a background command is
                    // something this conversation started, so it reads as the last thing that happened
                    // in it. It scrolls with the transcript, which is the trade - the panel is reached
                    // from the bottom of the thread, not from a bar that is always on screen.
                    footer={
                      <>
                        {/* The turn line's own slot only exists once a reply does, and the worktree is
              cut before there is one; this sits where that line will appear. */}
                        {!conversation.turn && conversation.preparing && (
                          <Box data-testid="chat-workspace-status">
                            <TurnStatus
                              turn={{ startedAt: conversation.preparing.since, tokens: null }}
                              activity={{ kind: 'tool', label: workspacePhrase(conversation.preparing) }}
                            />
                          </Box>
                        )}
                        {/* The panel lists these itself while it is on screen. */}
                        {!panelShown && (
                          <BackgroundTaskChip running={background.running} onClick={() => setTasksPanelOpen(true)} />
                        )}
                      </>
                    }
                  />
                </WebUploadsContext.Provider>
              </FilePathLinkProvider>
            </ImageMenuProvider>
          </SessionOpenerContext.Provider>
        </ArtifactBrowserContext.Provider>
      </WebLinkContext.Provider>
    </VideoJobsContext.Provider>
  );

  const threadDockMode: ThreadDockMode = !orchestratorShown ? 'chat' : dockVisible ? 'docked' : 'hidden';
  const compactPill: CompactPillAction | null =
    conversation.autoCompaction?.status !== 'running'
      ? null
      : threadDockMode === 'hidden'
        ? 'show'
        : compactRowInView
          ? null
          : 'jump';
  const onCompactPill = () => {
    if (compactPill === 'jump') {
      setLatestRequest(request => request + 1);
      return;
    }
    // As the ambient Talk button does: it also brings back a dock the Tavern settled or Fill window hid.
    wakeAmbient();
    focusParentChat();
  };
  const sceneConversation =
    orchestratorShown &&
    !orchestratorPrefs.focus &&
    !orchestratorSplit &&
    ORCHESTRATOR_VIEW_INFO[orchestratorView].group === 'scene';
  const handledConversationClicks = useRef(new WeakSet<Event>());
  useEffect(() => {
    if (!sceneConversation || !dockVisible) return;
    const onClick = (event: MouseEvent) => {
      if (handledConversationClicks.current.has(event)) return;
      if (event.target instanceof Element && event.target.closest('[role="menu"], [role="listbox"], [role="dialog"]'))
        return;
      setDockOpen(false);
    };
    window.addEventListener('click', onClick);
    return () => window.removeEventListener('click', onClick);
  }, [sceneConversation, dockVisible, setDockOpen]);

  return (
    <Box
      sx={{ ...chatShellRootSx, ...(glow && { backgroundImage: AMBIENT_WASH }) }}
      {...drop.handlers}
      data-testid="chat-shell"
      onFocusCapture={event => {
        if (!sceneConversation || !(event.target instanceof Element)) return;
        if (!event.target.matches('[data-testid="chat-composer-input"]')) return;
        wakeAmbient();
        setDockOpen(true);
        setConversationRequest(request => request + 1);
      }}
      onClickCapture={event => {
        handledConversationClicks.current.add(event.nativeEvent);
        if (!sceneConversation || !dockVisible || !(event.target instanceof Element)) return;
        if (!event.currentTarget.contains(event.target)) return;
        if (threadHost.current?.contains(event.target)) return;
        if (event.target.closest('[data-conversation-toggle]')) return;
        // Fill window hides the dock and Exit brings it back as it was, so neither click closes it.
        if (event.target.closest('[data-fill-window-toggle]')) return;
        if (event.target.closest('[data-testid="chat-composer-input"]')) return;
        setDockOpen(false);
      }}
    >
      <SpawnFailureToast />
      {sessionCopy.toast}
      {conversation.localCopy && conversation.localCopy.sessionId === activeId && (
        <Suspense fallback={null}>
          <LocalCopyDialog
            key={conversation.localCopy.sessionId}
            reason={conversation.localCopy.reason}
            explanation={conversation.localCopy.explanation}
            onCancel={keepSynced}
            onContinue={openLocalCopy}
            {...(headerProject && {
              explanation: `${conversation.localCopy.explanation ?? localCopyExplanation(conversation.localCopy.reason)} The copy is not part of ${headerProject.name}.`,
            })}
          />
        </Suspense>
      )}
      {deleteSessionId && (
        <Suspense fallback={null}>
          <DeleteSessionDialog
            key={deleteSessionId}
            sessionId={deleteSessionId}
            title={deleteTarget?.title ?? ''}
            nested={deleteNested}
            inspectWorktrees={deleteCapabilities.desktopChat}
            defaultRemoveWorktree={!deleteRequest?.keepWorktree}
            webChat={deleteTarget?.importOrigin?.kind === 'b4m-web'}
            onDelete={onDelete}
            onClose={() => setDeleteRequest(null)}
          />
        </Suspense>
      )}
      {townMissing && (
        <Snackbar
          open
          role="status"
          variant="soft"
          color="neutral"
          autoHideDuration={4000}
          onClose={() => setTownMissing(false)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
          data-testid="town-missing-notice"
        >
          Not in the Town yet
        </Snackbar>
      )}
      {deletingCount > 0 && !deleteFailure && (
        <Snackbar
          open
          role="status"
          variant="soft"
          anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
          data-testid="delete-session-progress"
        >
          {deletingCount === 1 ? 'Deleting conversation...' : `Deleting ${deletingCount} conversations...`}
        </Snackbar>
      )}
      {deleteFailure && (
        <Snackbar
          open
          color="danger"
          variant="soft"
          anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
          data-testid="delete-session-failure"
          endDecorator={
            <Stack direction="row" spacing={0.5}>
              <ReportThisButton message={deleteFailure.message} source="delete chat" />
              {sessions.some(session => session.id === deleteFailure.id) && (
                <Button
                  size="sm"
                  variant="soft"
                  color="danger"
                  onClick={() => {
                    openDeleteDialog(deleteFailure.id, true);
                    setDeleteFailures(current => current.slice(1));
                  }}
                  data-testid="delete-session-retry-btn"
                >
                  Review deletion
                </Button>
              )}
              <Button
                size="sm"
                variant="plain"
                color="danger"
                onClick={() => setDeleteFailures(current => current.slice(1))}
              >
                Dismiss
              </Button>
            </Stack>
          }
        >
          <div>
            <Typography level="title-sm" textColor="inherit">
              {deleteFailure.title ? `Could not delete "${deleteFailure.title}"` : 'Deletion failed'}
            </Typography>
            <Typography level="body-sm" textColor="inherit">
              {deleteFailure.message}
            </Typography>
          </div>
        </Snackbar>
      )}
      {drop.over && (
        <Box
          sx={{
            position: 'absolute',
            inset: 0,
            zIndex: 'modal',
            display: 'grid',
            placeItems: 'center',
            bgcolor: 'background.backdrop',
            border: '2px dashed',
            borderColor: 'primary.outlinedBorder',
            // The overlay must not eat the drop it is announcing; the handlers are on the
            // element underneath it.
            pointerEvents: 'none',
          }}
          data-testid="chat-drop-overlay"
        >
          <Typography level="title-md">{inFiles ? 'Drop to upload' : 'Drop to attach'}</Typography>
        </Box>
      )}

      {/* Hidden rather than unmounted in Fill window, so the sidebar keeps its scroll and search. */}
      <Box data-testid="chat-shell-navigation" sx={{ display: fillWindow.on ? 'none' : 'contents' }}>
        <PlaceRail
          place={place}
          sidebarCollapsed={collapsed}
          onSelect={selectPlaceFromRail}
          needsYou={needsYou}
          filesIntro={filesIntroVisible(filesIntro)}
          optionalPlaces={optionalPlaces}
          account={account?.({
            status: (
              <TurnDot
                state={turnState({ streaming: turnOpen, disabled: !activeId || creatingCode, notReady: unbound })}
              />
            ),
            spentAt: conversation.settledTurns,
            customizeAttention,
            onOpenCustomize: () => openCustomize(),
            onOpenModels: () => setScreen('models'),
          })}
        />

        {/* Studio and Artifacts, like web's, carry their own header and filters in the main pane: no sidebar. */}
        {inStudio || inArtifacts ? null : inLibrary ? (
          !collapsed && (
            <Suspense fallback={<Box sx={{ width: readSidebarWidth(), flexShrink: 0 }} />}>
              <LibrarySidebar
                width={readSidebarWidth()}
                filter={libraryFilter}
                onSelectFilter={filter => {
                  setScreen('conversation');
                  setLibraryFilter(filter);
                }}
                onToggleCollapsed={() => setCollapsed(current => !current)}
              />
            </Suspense>
          )
        ) : inAgents || inBob || inTown ? null : (
          <SessionList
            webProjects={sidebarProjects}
            revealRequest={projectReveal}
            sessions={sessions}
            mode={mode}
            loading={loading}
            paging={sessionPaging}
            searchSessions={searchSessions}
            signedIn={importState?.signedIn}
            activeId={selectedRosterId ?? activeId}
            statuses={statuses}
            prSummaries={prSummaries}
            unreadReplies={unreadReplies}
            collapsed={collapsed}
            onToggleCollapsed={() => setCollapsed(current => !current)}
            onSelect={selectSessionInSurface}
            onOpenMessageResult={openMessageResult}
            onCreate={() => void onCreate()}
            onOpenMissionControl={() => setScreen('mission-control')}
            onCreateInProject={(hostId, directory) => void onCreateInProject(hostId, directory)}
            onCreateInSection={sectionId => void onCreateInSection(sectionId)}
            onNewSessionOnHost={hostId => void startOnHost(hostId)}
            onAddProject={(hostId, directory) => void startOnHost(hostId, directory)}
            hostListings={hostListings}
            onDelete={openDeleteDialog}
            onDeleteMany={onDeleteMany}
            onArchiveMany={onArchiveMany}
            onTogglePin={session => void togglePin(session)}
            onSetOrchestratorLabel={(session, label) => void setOrchestratorLabel(session, label)}
            onToggleArchived={session => void toggleArchived(session)}
            onRename={(session, title) => void rename(session, title)}
            onExport={(session, format) => void sessionCopy.exportSession(session, format)}
            onCopySession={(session, kind) => void sessionCopy.copy(session, kind)}
            onShowInTown={offerTown ? target => showInTown(target) : undefined}
            renameError={renameError}
            onDismissRenameError={clearRenameError}
            userSections={userSections}
            sectionActions={sectionActions}
            sectionError={sectionError}
            onDismissSectionError={dismissSectionError}
            syncHints={
              onOpenImportSettings
                ? (empty, fallback) => (
                    <SidebarSyncHints
                      empty={empty}
                      fallback={fallback}
                      showWebSync={mode === 'chat'}
                      onOpenSettings={onOpenImportSettings}
                    />
                  )
                : undefined
            }
            onTurnOnWebSync={
              importState?.signedIn && !webSyncOn && onOpenImportSettings
                ? () => onOpenImportSettings('b4m-web')
                : undefined
            }
          />
        )}
      </Box>

      {screen !== 'conversation' && updateNotice}
      {/* Hidden rather than unmounted for a while after leaving, so coming back does not reload the page. */}
      {townMounted && townSignedIn && townAvailability === 'available' && (
        <Box
          key={`town:${studioAccountKey}`}
          sx={{ display: townOnScreen ? 'flex' : 'none', flex: 1, minWidth: 0, minHeight: 0 }}
        >
          <Suspense fallback={placeFallback}>
            <TownPlace
              api={window.b4m.town}
              user={townAccount}
              sessions={townRoster}
              chats={townChatList}
              artifacts={townArtifactList}
              active={townOnScreen}
              onOpenSession={selectSessionInSurface}
              onOpenArtifact={openTownArtifact}
              onOpenConnectors={() => openCustomize('connectors', true)}
              focus={shownInTown && !shownInTown.answered ? shownInTown : null}
              onFocused={onTownFocused}
            />
          </Suspense>
        </Box>
      )}
      {screen === 'mission-control' ? (
        <Suspense fallback={placeFallback}>
          <MissionControl
            sessions={sessions}
            statuses={statuses}
            background={backgroundJobs}
            presenting={orchestratorPrefs.presenter}
            onOpen={missionControl.open}
            onOpenBeside={missionControl.openBeside}
            onClose={() => setScreen('conversation')}
          />
        </Suspense>
      ) : screen === 'models' ? (
        <Suspense fallback={placeFallback}>
          <ModelsScreen
            onClose={() => {
              setChatOnError(null);
              setScreen('conversation');
            }}
            inUse={modelsInUse}
            onOpenModelServers={onOpenModelServers}
            chatWith={chatWith}
            modelWith={modelWith}
            catalog={catalog}
            chatError={chatOnError}
            onDismissChatError={() => setChatOnError(null)}
          />
        </Suspense>
      ) : screen === 'skill-market' ? (
        <Suspense fallback={placeFallback}>
          <SkillMarketPanel initial={marketListing} onClose={() => openCustomize()} />
        </Suspense>
      ) : screen === 'customize' ? (
        <CustomizeScreen
          sessionId={activeId}
          initialTab={customizeTab}
          onConnected={customizeForTown && inTown ? () => setScreen('conversation') : undefined}
          onClose={() => setScreen('conversation')}
          onOpenSkillMarket={openSkillMarket}
        />
      ) : inStudio ? (
        <Suspense fallback={placeFallback}>
          <StudioMain
            area={studioArea}
            onAreaChange={setStudioArea}
            kind={studioKind}
            onKindChange={setStudioKind}
            controller={studio && studio.sessionId === studioSession.sessionId ? studio : undefined}
            ready={!!studioSession.sessionId}
            unavailableReason={studioPlaceReason}
            productions={
              <Suspense fallback={placeFallback}>
                <StudioProductions
                  onDirected={sendDirectedTurn}
                  onOpenInChat={openDirectedInChat}
                  directingProductionIds={directingProductionIds}
                  directedSessions={directedSessions}
                />
              </Suspense>
            }
            library={
              <Suspense fallback={placeFallback}>
                <LibraryMain
                  filter="all"
                  accountKey={studioAccountKey}
                  api={window.b4m.library}
                  onOpenSession={selectSession}
                  onOpenStudio={() => setStudioArea('create')}
                />
              </Suspense>
            }
          />
        </Suspense>
      ) : inArtifacts ? (
        <Suspense fallback={placeFallback}>
          <ArtifactsMain
            key={studioAccountKey}
            auth={auth}
            accountKey={studioAccountKey}
            reload={artifactsReload}
            onRefresh={() => setArtifactsReload(current => current + 1)}
            onOpenInChat={openArtifactInChat}
            openRequest={artifactRequest?.account === studioAccountKey ? artifactRequest.summary : null}
            onOpened={clearArtifactRequest}
            onShowInTown={offerTown ? showArtifactInTown : undefined}
          />
        </Suspense>
      ) : inAgents ? (
        <Suspense fallback={placeFallback}>
          <AgentsPlace
            groups={board}
            onOpen={selectSessionInSurface}
            onMarkRead={markSessionViewed}
            onOpenMissionControl={() => setScreen('mission-control')}
          />
        </Suspense>
      ) : inFiles ? (
        <Suspense fallback={placeFallback}>
          <FilesPlace
            key={studioAccountKey}
            api={window.b4m.accountFiles}
            uploads={fileUploads}
            online={online}
            introVisible={filesIntroVisible(filesIntro)}
            onDismissIntro={() => setFilesIntro(dismissFilesIntro)}
            onShowGenerated={() => {
              setFilesIntro(dismissFilesIntro);
              setLibraryFilter('all');
            }}
          />
        </Suspense>
      ) : inLibrary && libraryFilter !== 'files' ? (
        <Suspense fallback={placeFallback}>
          <LibraryMain
            filter={libraryFilter}
            accountKey={studioAccountKey}
            api={window.b4m.library}
            onOpenSession={selectSession}
            onOpenStudio={() => selectPlace('studio')}
          />
        </Suspense>
      ) : inTown ? null : inBob ? (
        <Suspense fallback={placeFallback}>
          <BobMain api={window.b4m.bob} accountKey={studioAccountKey} />
        </Suspense>
      ) : (
        <Box
          ref={setStudioRegion}
          sx={{
            position: 'relative',
            display: 'flex',
            flexDirection: studioOpen && studioPaneLayout(studioWidth) === 'stacked' ? 'column' : 'row',
            flex: 1,
            minWidth: 0,
            minHeight: 0,
          }}
        >
          <Stack
            ref={conversationColumn}
            data-testid="chat-conversation-column"
            sx={{ flex: 1, minWidth: 0, minHeight: 0, ...columnStackSx, [SESSION_PANEL_SPACE_VAR]: `${panelSpace}px` }}
          >
            <Box
              data-testid="chat-conversation-header"
              sx={{ borderBottom: '1px solid', borderColor: 'divider', display: fillWindow.on ? 'none' : undefined }}
            >
              <Box sx={{ ...contentColumnSx, py: 1.25, display: 'flex', alignItems: 'center', gap: 1 }}>
                <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 1 }}>
                  {temporaryChat && !draftActive && !opening && (
                    <Chip
                      size="sm"
                      variant="soft"
                      color="neutral"
                      startDecorator={<TemporaryChatIcon size={14} />}
                      sx={{ flexShrink: 0 }}
                      data-testid="chat-temporary-chip"
                    >
                      Temporary
                    </Chip>
                  )}
                  {headerProject && activeId && (
                    <ProjectBreadcrumb
                      name={headerProject.name}
                      onReveal={() => setProjectReveal({ sessionId: activeId, at: Date.now() })}
                    />
                  )}
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    {/* A failed open is read-only, the copy last seen included, so its title cannot be renamed. */}
                    {openFailed && activeSummary ? (
                      <Typography level="title-sm" noWrap data-testid="chat-session-title">
                        {activeSummary.title}
                      </Typography>
                    ) : conversation.session ? (
                      presentingStage ? (
                        <Typography level="title-sm" noWrap data-testid="chat-session-title">
                          Orchestrator
                        </Typography>
                      ) : (
                        <SessionHeader
                          title={activeSummary?.title ?? conversation.session.title}
                          onRename={title =>
                            void (activeSummary ? rename(activeSummary, title) : conversation.rename(title))
                          }
                        />
                      )
                    ) : opening ? null : (
                      <Typography level="title-sm" textColor="text.tertiary">
                        No conversation open
                      </Typography>
                    )}
                  </Box>
                </Box>
                <OrchestrateToggle
                  states={spawnedStates}
                  enabled={agentsSurfaceAvailable}
                  parentNeedsYou={!!activeId && statuses.get(activeId) === 'needs-action'}
                  surface={orchestrating ? 'orchestrate' : 'chat'}
                  onSurfaceChange={orchestratorPrefs.setSurface}
                />
                <Box
                  data-testid="chat-header-tools"
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.5,
                    // Only beside the Chat / Agents switch, which renders nothing when it has nothing to switch.
                    '[data-testid="chat-surface-toggle"] + &': {
                      ml: 0.5,
                      pl: 1,
                      borderLeft: '1px solid',
                      borderColor: 'divider',
                    },
                  }}
                >
                  {shareableHere && (
                    <Tooltip size="sm" variant="soft" placement="bottom-end" title="Share">
                      <IconButton
                        size="sm"
                        variant={shareOpen ? 'soft' : 'plain'}
                        color="neutral"
                        aria-label="Share"
                        aria-haspopup="dialog"
                        aria-expanded={shareOpen}
                        onClick={() => setShareOpen(true)}
                        data-testid="chat-share-btn"
                      >
                        <ShareIcon />
                      </IconButton>
                    </Tooltip>
                  )}
                  {shareOpen && shareableHere && conversation.session && (
                    <ShareChatDialog
                      key={conversation.session.id}
                      session={{
                        id: conversation.session.id,
                        title: activeSummary?.title ?? conversation.session.title,
                        importOrigin: conversation.session.importOrigin,
                      }}
                      onClose={() => setShareOpen(false)}
                    />
                  )}
                  {blankChatId && draftActive && draftSession?.mode === 'chat' && (
                    <Tooltip
                      size="sm"
                      variant="soft"
                      placement="bottom-end"
                      title={temporaryChat ? 'Turn off temporary chat' : 'Turn on temporary chat'}
                    >
                      <IconButton
                        size="sm"
                        variant={temporaryChat ? 'soft' : 'plain'}
                        color={temporaryChat ? 'primary' : 'neutral'}
                        aria-pressed={temporaryChat}
                        aria-label="Temporary chat"
                        onClick={() => sessionDraft.setTemporary(!temporaryChat)}
                        data-testid="chat-temporary-toggle-btn"
                      >
                        <TemporaryChatIcon />
                      </IconButton>
                    </Tooltip>
                  )}
                  {loop && (!panelShown || panelPrefs.collapsed.has('background')) && (
                    <LoopHeaderControls
                      state={loop}
                      onOpen={() => {
                        if (!panelShown) togglePanel();
                        if (panelPrefs.collapsed.has('background')) panelPrefs.toggleSection('background');
                      }}
                    />
                  )}
                  {panelAvailable && (
                    <Tooltip
                      size="sm"
                      variant="soft"
                      placement="bottom-end"
                      title={panelShown ? 'Hide the session panel' : 'Show the session panel'}
                    >
                      <IconButton
                        ref={panelToggle}
                        size="sm"
                        variant={panelShown ? 'soft' : 'plain'}
                        color="neutral"
                        aria-expanded={panelShown}
                        aria-controls={panelShown ? SESSION_PANEL_ID : undefined}
                        aria-label={panelShown ? 'Hide the session panel' : 'Show the session panel'}
                        onClick={togglePanel}
                        data-testid="chat-toggle-session-panel-btn"
                      >
                        <PanelRightIcon />
                      </IconButton>
                    </Tooltip>
                  )}
                  <OpenPaneButtons panes={paneControls} focusAfterClose={panesMenuButtonRef} />
                  <PanesMenu
                    buttonRef={panesMenuButtonRef}
                    panes={paneControls}
                    historyOn={!opening && conversation.session?.historyEnabled === true}
                  />
                  {/* Drawn at every width, so the buttons beside it never shift and focus is never
                  dropped as the window crosses the breakpoint; narrower, the tooltip says why
                  nothing shows beside the conversation. */}
                  <Tooltip
                    size="sm"
                    variant="soft"
                    placement="bottom-end"
                    title={replyStatsToggleTitle({
                      persisted: !!persistedId,
                      orchestratorShown,
                      railFits: statsRailFits,
                      railOn: statsRailOn,
                    })}
                  >
                    <Box component="span" sx={{ display: 'inline-flex' }}>
                      <IconButton
                        size="sm"
                        variant={statsRailOn && persistedId ? 'soft' : 'plain'}
                        color="neutral"
                        disabled={!persistedId}
                        aria-pressed={statsRailOn}
                        aria-label={statsRailOn ? 'Hide reply stats' : 'Show reply stats'}
                        onClick={() => setReplyStatsRail(!statsRailOn)}
                        data-testid="chat-toggle-reply-stats-btn"
                      >
                        <StatsIcon />
                      </IconButton>
                    </Box>
                  </Tooltip>
                  {persistedId && conversation.session?.id === persistedId && (
                    <SessionOverflowMenu
                      onShowInTown={openTownTarget && offerTown ? () => showInTown(openTownTarget) : undefined}
                      onExport={
                        capabilities.desktopChat
                          ? format =>
                              void sessionCopy.exportSession(
                                { id: persistedId, title: conversation.session?.title ?? '' },
                                format
                              )
                          : undefined
                      }
                      artifactActions={{ artifacts: artifactsInSession, onOpen: openSessionArtifact }}
                      onCopy={kind =>
                        void sessionCopy.copy(
                          {
                            id: persistedId,
                            model: conversation.session?.model ?? '',
                            engine: conversation.session?.engine,
                            lastModel: lastRanModelOf(conversation.messages),
                          },
                          kind
                        )
                      }
                    />
                  )}
                </Box>
              </Box>
            </Box>

            {/* The region the session panel floats over: the thread and nothing below it, so the
              card can never reach the composer, and everything it does not cover stays live. */}
            <Box
              ref={threadRegion}
              data-testid="chat-update-notice-region"
              sx={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
            >
              {/* One tree for both surfaces, so entering or leaving orchestrate, or toggling the dock,
                never remounts the thread and loses the reader's place in it. */}
              <Box
                data-testid="chat-thread-region"
                sx={{
                  position: 'relative',
                  display: 'flex',
                  flex: 1,
                  minHeight: 0,
                  pr: `${panelSpace}px`,
                  // The row reserves the rail once, including for the orchestrator's narrower dock.
                  [SESSION_PANEL_SPACE_VAR]: '0px',
                  transition: `padding-right ${COLUMN_LAYOUT_TRANSITION}`,
                  '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
                  '&:has([data-agent-details-open="true"]) > [data-scene-conversation]': {
                    visibility: 'hidden',
                  },
                  ...(glow && { [`&:has([${EMPTY_STATE_ATTRIBUTE}])`]: { backgroundImage: ambientGlow() } }),
                }}
              >
                {orchestratorShown && (
                  <Suspense fallback={null}>
                    <OrchestratorSurface
                      // Keyed so a switch between orchestrating parents resets selection and sort, and never reuses sprites.
                      key={activeId}
                      rootId={activeId}
                      sessions={sessions}
                      statuses={statuses}
                      preparing={preparing}
                      background={backgroundJobs}
                      prSummaries={prSummaries}
                      unreadReplies={unreadReplies}
                      devTools={agentDevTools}
                      canStartAgents={orchestrateCapable}
                      layout={orchestratorLayout}
                      onLayoutChange={changeOrchestratorLayout}
                      actions={agentActions}
                      onOpenPrLink={(_sessionId, url) => openInBrowserPane(url)}
                      introPlaying={introPhase === 'playing'}
                      onParentFocus={focusParentChat}
                      onParentToggle={toggleParentChat}
                      report={parentReport}
                      onReadReport={readParentReport}
                      selection={{ id: selectedRosterId, onChange: setSelectedAgentId }}
                      focusAgent={agentFocus?.rootId === activeId ? agentFocus.agentId : null}
                      onFocusAgentConsumed={clearAgentFocus}
                      desk={innkeeperDesk}
                      ambient={stageAmbient}
                      focus={stageFocus}
                      composer={stageComposer}
                      conversationRequest={conversationRequest}
                      presenter={stagePresenter}
                      hideDoneBubbles={stageHideDoneBubbles}
                      paneSessions={paneSessions}
                      fillWindow={fillWindow}
                      dockControl={
                        <Tooltip
                          size="sm"
                          variant="soft"
                          placement="bottom-end"
                          title={orchestratorPrefs.dockOpen ? 'Hide the conversation' : 'Show the conversation'}
                        >
                          <IconButton
                            size="sm"
                            variant={orchestratorPrefs.dockOpen ? 'soft' : 'plain'}
                            color="neutral"
                            aria-pressed={orchestratorPrefs.dockOpen}
                            aria-label={orchestratorPrefs.dockOpen ? 'Hide the conversation' : 'Show the conversation'}
                            ref={dockToggle}
                            data-conversation-toggle
                            onClick={() => {
                              if (
                                sceneConversation &&
                                threadHost.current?.parentElement?.querySelector('[data-agent-details-open="true"]')
                              ) {
                                focusParentChat();
                              } else {
                                setDockOpen(!orchestratorPrefs.dockOpen);
                                if (!orchestratorPrefs.dockOpen) setConversationRequest(request => request + 1);
                              }
                            }}
                            data-testid="orchestrator-dock-toggle-btn"
                          >
                            <ConversationIcon />
                          </IconButton>
                        </Tooltip>
                      }
                    />
                  </Suspense>
                )}
                <ThreadDock
                  mode={threadDockMode}
                  hostRef={threadHost}
                  onClose={closeDock}
                  scene={sceneConversation ? { skin: ORCHESTRATOR_VIEW_INFO[orchestratorView].detailsSkin } : undefined}
                >
                  <ArtifactPaneContext.Provider value={artifactPaneContext}>{thread}</ArtifactPaneContext.Provider>
                </ThreadDock>
              </Box>

              {panelDrawn && conversation.session && (
                <SessionPanel
                  // Keyed so an action error or an unfolded list does not follow the user to the next
                  // conversation.
                  key={`panel-${activeId ?? 'none'}`}
                  variant={panelDocked ? 'docked' : 'overlay'}
                  collapsed={panelPrefs.collapsed}
                  onToggleSection={panelPrefs.toggleSection}
                  onDismiss={closePanelPopover}
                  anchor={panelToggle}
                  environment={{
                    project: panelProject,
                    ...(conversation.session.grantedDirectories
                      ? { grantedDirectories: conversation.session.grantedDirectories }
                      : {}),
                    binding: conversation.project,
                    settledTurns: conversation.settledTurns,
                    inUse: conversation.messages.length > 0 || groundingLocked,
                    preparing: conversation.preparing !== null,
                  }}
                  changes={{
                    workspace: workspaceChanges,
                    hasPullRequest,
                    pullRequest,
                    pullRequestActions: {
                      onDismiss: () =>
                        activeId ? window.b4m.pullRequests.dismiss(activeId) : Promise.resolve({ ok: true as const }),
                      onRefresh: () => activeId && void window.b4m.pullRequests.refresh(activeId),
                      onSetOption: (option, enabled) =>
                        activeId
                          ? window.b4m.pullRequests.setOption(activeId, option, enabled)
                          : Promise.resolve({ ok: false as const, error: 'No conversation is open.' }),
                      onOpenLink: openInBrowserPane,
                    },
                    busy: turnOpen,
                    // Straight to the conversation, not through onSend: that one also sends whatever
                    // is attached in the composer, which the user staged for a different message.
                    onCreatePullRequest: changes => void conversation.send(createPullRequestPrompt(changes)),
                  }}
                  context={composerUsage}
                  plan={{ todos: plan, turnOpen }}
                  background={{
                    loop,
                    processes: background.processes,
                    spawned,
                    onStopProcess: background.stop,
                    onStopSession: sessionId => void hostChat.stopReply(sessionId),
                    onOpenSession: selectSession,
                    onShowOutput: () => setTasksPanelOpen(true),
                  }}
                />
              )}
              {/* A modal panel leaves no room for a second card; Home keeps the update controller mounted. */}
              {(!panelShown || panelDocked) && updateNotice}
            </Box>

            {ambient.settled && (
              <Box sx={contentColumnSx}>
                <Box
                  data-testid="orchestrator-ambient-chip-row"
                  sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.5, py: 1 }}
                >
                  <Button
                    size="sm"
                    variant="soft"
                    color="neutral"
                    onClick={() => {
                      wakeAmbient();
                      focusParentChat();
                    }}
                    data-testid="orchestrator-ambient-talk-btn"
                  >
                    {stageCopy.talk}
                  </Button>
                  {ambientHint && (
                    <Typography level="body-xs" textColor="text.tertiary" data-testid="orchestrator-ambient-hint">
                      Move the mouse to bring the controls back
                    </Typography>
                  )}
                </Box>
              </Box>
            )}
            {/* Outside the composer region, which a quiet Tavern or a tucked composer hides. */}
            {compactPill && (
              <Box sx={contentColumnSx}>
                <CompactPill action={compactPill} onClick={onCompactPill} />
              </Box>
            )}
            {/* Hidden, never unmounted, while the Tavern is quiet or fills the window: the composer keeps its draft. */}
            <Box
              data-testid="chat-composer-region"
              sx={{ display: ambient.settled || fillWindow.on || composerTucked ? 'none' : 'contents' }}
              onKeyDown={event => {
                if (!orchestrating || !orchestratorPrefs.hideComposer) return;
                if (event.key !== 'Escape' || event.defaultPrevented) return;
                if (!(event.target instanceof HTMLTextAreaElement) || event.target.value !== '') return;
                if (draft.attachments.length > 0 || draft.uploads.length > 0 || draft.failed.length > 0) return;
                tuckComposer();
              }}
            >
              {!panelShown && <TodoPanel todos={plan} turnOpen={turnOpen} />}

              {/* A /compact or /clear is a round trip the user is waiting on, with nothing streaming into the
              thread to show for it; an automatic compaction has its row in the thread (MessageThread's
              CompactingRow). */}
              {conversation.commandProgress && (
                <Box sx={contentColumnSx}>
                  <Alert size="sm" color="neutral" variant="soft" data-testid="chat-command-progress">
                    {conversation.commandProgress}
                  </Alert>
                </Box>
              )}

              {openError && (
                <Box sx={contentColumnSx}>
                  <Alert
                    size="sm"
                    color="danger"
                    variant="soft"
                    endDecorator={<ReportThisButton message={openError} source="open chat" />}
                    data-testid="chat-open-error"
                  >
                    {openError}
                  </Alert>
                </Box>
              )}

              {conversation.notice && (
                <Box sx={contentColumnSx}>
                  <Alert
                    size="sm"
                    color="warning"
                    variant="soft"
                    sx={{ cursor: 'pointer', whiteSpace: 'pre-line' }}
                    onClick={conversation.dismissNotice}
                    endDecorator={conversation.noticeOffersUpgrade ? <UpgradeNoticeButton /> : undefined}
                    data-testid="chat-notice"
                  >
                    {conversation.notice}
                  </Alert>
                </Box>
              )}

              {addFolderAlert && (
                <Box sx={contentColumnSx}>
                  <Alert
                    size="sm"
                    color={addFolderAlert.color}
                    variant="soft"
                    sx={{ cursor: 'pointer' }}
                    onClick={() => clearAddFolderAlert(activeId ?? NO_CHAT)}
                    endDecorator={
                      addFolderAlert.color === 'danger' && (
                        <ReportThisButton message={addFolderAlert.text} source="add folder" />
                      )
                    }
                    data-testid={addFolderAlert.color === 'danger' ? 'chat-add-folder-error' : 'chat-add-folder-notice'}
                  >
                    {addFolderAlert.text}
                  </Alert>
                </Box>
              )}

              {defaultsReadError && defaultsSessionId && (
                <Box sx={contentColumnSx}>
                  <Alert
                    size="sm"
                    color="warning"
                    variant="soft"
                    sx={{ cursor: 'pointer' }}
                    onClick={() => clearDefaultsReadFailure(defaultsSessionId)}
                    data-testid="chat-model-defaults-error"
                  >
                    {defaultsReadError}
                  </Alert>
                </Box>
              )}

              {codeError && (
                <Box sx={contentColumnSx}>
                  <Alert
                    size="sm"
                    color="danger"
                    variant="soft"
                    sx={{ cursor: 'pointer' }}
                    onClick={clearCodeError}
                    endDecorator={<ReportThisButton message={codeError} source="new session" />}
                    data-testid="chat-code-create-error"
                  >
                    {codeError}
                  </Alert>
                </Box>
              )}

              {sideChatError?.sessionId === activeId && (
                <Box sx={contentColumnSx}>
                  <Alert
                    size="sm"
                    color="danger"
                    variant="soft"
                    sx={{ cursor: 'pointer' }}
                    onClick={() => setSideChatError(null)}
                    endDecorator={<ReportThisButton message={sideChatError.error} source="side chat" />}
                    data-testid="chat-side-chat-error"
                  >
                    {sideChatError.error}
                  </Alert>
                </Box>
              )}

              {presentingStage && (
                <PresenterPendingNotice
                  count={heldRelays.held.length + decisionsFor(persistedId, taskDecisions).length}
                  onTurnOff={() => orchestratorPrefs.setPresenter(false)}
                />
              )}

              {!presentingStage && (
                <>
                  <HeldRelayCard held={heldRelays.held} onResolve={heldRelays.resolve} onOpenSession={selectSession} />

                  <TaskDecisionCards
                    sessionId={persistedId}
                    decisions={composerRegionDecisions}
                    onOpenSession={selectSession}
                  />

                  <SpawnSuggestionTray
                    suggestions={spawnSuggestions.suggestions}
                    onStart={onStartSuggestion}
                    onDismiss={spawnSuggestions.dismiss}
                    location={spawnLocation}
                  />

                  {/* Agent View's stage already shows every agent, its state and branch (on hover). */}
                  {!orchestrating && (
                    <ChildrenStrip
                      sessions={sessions}
                      statuses={statuses}
                      parentId={persistedId}
                      reportedIds={reportedChildIds}
                      onOpenSession={selectSession}
                    />
                  )}
                </>
              )}

              {/* After first use, an unbound session or a hidden panel error still needs these controls
            above the composer. Empty Code sessions render them in the transcript instead. */}
              {showSessionChips && conversation.session && (
                <SessionChips
                  project={conversation.session.project ?? null}
                  {...(conversation.session.grantedDirectories
                    ? { grantedDirectories: conversation.session.grantedDirectories }
                    : {})}
                  binding={conversation.project}
                  settledTurns={conversation.settledTurns}
                  inUse={conversation.messages.length > 0 || groundingLocked}
                  preparing={conversation.preparing !== null}
                />
              )}
              {conversation.session && !openFailed && conversation.session.mode !== 'code' && (
                <GrantedFolderChips
                  directories={conversation.session.grantedDirectories ?? []}
                  onRemove={conversation.project.removeContextDirectory}
                />
              )}

              <CacheExpiryNote
                stamp={promptCache}
                model={modelOption}
                contextTokens={composerUsage.contextTokens ?? 0}
                ttl={cacheTtlFor(modelOption)}
                turnOpen={turnOpen}
                sx={contentColumnSx}
              />

              {showScenePicker && (
                <Box sx={contentColumnSx}>
                  <ScenePicker onPick={pickScene} />
                </Box>
              )}

              <Composer
                sessionId={activeId}
                webLinked={linkedWebChat}
                promptHistory={sentPrompts}
                disabled={!activeId || deletingActiveSession || creatingCode || sessionDraft.busy || openFailed}
                disabledPlaceholder={deletingActiveSession ? 'Deleting conversation...' : disabledPlaceholder}
                streaming={turnOpen}
                attachments={draft}
                canAttach={capabilities.attachments}
                blockedReason={blockedReason}
                blockedAction={blockedAction}
                blockedNotice={blockedNotice}
                // Blocked rather than refused: a refused send has already cleared the box.
                notReady={
                  auth?.reauthRequired && !(conversation.session && isLocalModel(conversation.session.model))
                    ? 'Sign in'
                    : unbound
                      ? 'No folder'
                      : linkedOffline
                        ? 'Offline'
                        : conversation.session && isLinkedChatBusy(conversation.session, turnOpen)
                          ? 'Replying'
                          : null
                }
                usage={composerUsage}
                contextStatus={
                  <ContextRing
                    tokens={composerUsage.contextSnapshot?.inputTokens ?? composerUsage.contextTokens}
                    limit={composerUsage.contextLimit}
                    modelId={conversation.session?.model ?? null}
                    promptCache={promptCache}
                    streaming={turnOpen}
                    hasReply={hasReply}
                    usage={composerUsage}
                    localSettings={activeHost === LOCAL_HOST_ID}
                  />
                }
                placeholder={composerPlaceholder}
                onSend={text => void onSend(text)}
                onStop={conversation.stop}
                {...(offeredCommands.size > 0 && {
                  onRunCommand: (name: string, args: string) => void conversation.runCommand(name, args),
                  offeredCommands,
                })}
                {...(capabilities.desktopChat && { onBrowseSkillMarket: () => openSkillMarket() })}
                // A Code session shares folders from its workspace controls instead. Both must say
                // Chat: for a frame after a mode switch, the open session is still the old mode's.
                addFolder={
                  mode === 'chat' && (conversation.session?.mode ?? 'chat') === 'chat'
                    ? { onClick: () => void addFolder(), disabled: opening || openFailed }
                    : null
                }
                dictation={{ signedIn: auth?.status === 'signed-in' && !auth.reauthRequired }}
                sessionMode={conversation.session?.mode ?? 'chat'}
                suggestion={nextPrompt.suggestion}
                onSuggestionDismissed={nextPrompt.dismiss}
                returned={conversation.returned}
                onReturnedConsumed={conversation.clearReturned}
                fill={composerFill}
                onFillConsumed={clearComposerFill}
                focusRequest={composerFocus}
                quote={activeId ? (quotes[activeId] ?? null) : null}
                onRemoveQuote={() => activeId && setQuote(activeId, null)}
                skills={skills}
                mentionSessions={sessions}
                leading={
                  <>
                    <HostComposerChip hostId={activeHost} />
                    {capabilities.sessionSettings && (
                      <ApprovalModePill
                        key={`approval:${activeId ?? ''}`}
                        mode={conversation.session?.approvalMode ?? 'ask'}
                        disabled={chatSettingsLocked}
                        onSelect={mode => void conversation.setApprovalMode(mode)}
                      />
                    )}
                    {capabilities.desktopChat && orchestrateCapable && (
                      <OrchestratePill
                        on={delegating}
                        disabled={!activeId}
                        policy={conversation.session?.orchestrationPolicy}
                        planner={conversation.session?.model}
                        models={catalog.models}
                        onChange={(on, budgetCredits) => void setOrchestrate(on, budgetCredits)}
                      />
                    )}
                  </>
                }
                footer={indicators =>
                  capabilities.sessionSettings ? (
                    <TuneTray
                      disabled={!activeId}
                      trailing={
                        <>
                          <ModelPicker
                            key={`model:${activeId ?? ''}`}
                            catalog={pickerCatalog}
                            modelId={conversation.session?.model ?? null}
                            disabled={chatSettingsLocked}
                            onSelect={model => void conversation.setModel(model)}
                            noLocal={capabilities.models && !linkedWebChat ? noLocal : null}
                            local={capabilities.models && localMode}
                            onOpenModels={() => setScreen('models')}
                            switchCredits={model =>
                              modelSwitchCredits(model, composerUsage.contextTokens ?? 0, cacheTtlFor(model))
                            }
                            servers={capabilities.models ? savedServers : []}
                            hasHistory={conversation.messages.length > 0}
                            sessionId={activeId}
                            session={conversation.session ?? null}
                          />
                          {indicators}
                        </>
                      }
                    >
                      {compact => (
                        <>
                          <ReasoningEffortPicker
                            key={`effort:${activeId ?? ''}`}
                            models={catalog.models}
                            modelId={conversation.session?.model ?? null}
                            effort={conversation.session?.reasoningEffort ?? 'default'}
                            defaultEffort={defaultEffort}
                            disabled={chatSettingsLocked}
                            compact={compact}
                            onSelect={effort => void conversation.setReasoningEffort(effort)}
                          />
                          {/* One per chat: Mod+1-9 switches chats from inside the dialog, and its edits belong to the old one. */}
                          <GenerationSettingsPicker
                            key={activeId ?? ''}
                            model={modelOption}
                            generation={conversation.session?.generation}
                            modelDefaults={modelDefaults ?? undefined}
                            effort={conversation.session?.reasoningEffort ?? 'default'}
                            disabled={chatSettingsLocked}
                            compact={compact}
                            onChange={conversation.setGeneration}
                          />
                          <PromptCacheTtlPicker
                            key={`cache:${activeId ?? ''}`}
                            model={modelOption}
                            ttl={sessionCacheTtl}
                            contextTokens={composerUsage.contextTokens ?? 0}
                            disabled={chatSettingsLocked}
                            compact={compact}
                            onSelect={ttl => void conversation.setPromptCacheTtl(ttl)}
                          />
                          {capabilities.models && !linkedWebChat && !chatSettingsLocked && (
                            <LocalContextPicker modelId={conversation.session?.model ?? null} compact={compact} />
                          )}
                        </>
                      )}
                    </TuneTray>
                  ) : (
                    indicators
                  )
                }
              />
            </Box>

            {terminalOpen && capabilities.terminal && activeId && (
              <Suspense fallback={null}>
                <TerminalPanel
                  key={activeId}
                  sessionId={activeId}
                  column={conversationColumn}
                  focusRequest={terminalFocus?.sessionId === activeId ? terminalFocus.seq : 0}
                  onHide={hideTerminal}
                  onOpenLink={openInBrowserPane}
                />
              </Suspense>
            )}
          </Stack>
          {studioOpen && (
            <Suspense fallback={null}>
              <StudioPane
                key={`${studioAccountKey}:${activeId ?? ''}:${studio?.workspaceId ?? ''}`}
                controller={studio?.sessionId === persistedId ? studio : undefined}
                unavailableReason={
                  !persistedId ? 'Send a message to start a conversation, then open Studio to create media.' : undefined
                }
                variant={studioPaneLayout(studioWidth)}
                onClose={() => {
                  setStudioOpen(false);
                  panesMenuButtonRef.current?.focus();
                }}
              />
            </Suspense>
          )}
        </Box>
      )}

      {/* The third column: a sibling of the conversation in the shell's flex row, not an
        overlay. The conversation keeps `flex: 1, minWidth: 0` and its reading column keeps
        `mx: 'auto'`, so opening this re-centres the transcript and the composer together -
        they share contentColumnSx, and neither one is told the panel exists.

        It is mounted only when there is something to show, so a panel left open never eats
        width on a conversation that has no background commands. */}
      {tasksOpen && background.processes.length > 0 && inSessionPlace && (
        <BackgroundTaskPanel
          processes={background.processes}
          wide={tasksWide}
          onToggleWide={toggleTasksWide}
          onClose={() => setTasksPanelOpen(false)}
          onStop={background.stop}
          onClearFinished={background.clearFinished}
        />
      )}

      {/* macOS only: `available` is false elsewhere, so the pane and its button never draw. */}
      {simulatorOpen && simulatorView.available && screen === 'conversation' && inSessionPlace && (
        <Suspense fallback={null}>
          <SimulatorPane state={simulatorView} onClose={toggleSimulator} />
        </Suspense>
      )}

      {openFile && openFile.sessionId === activeId && screen === 'conversation' && inSessionPlace && (
        <Suspense fallback={null}>
          <FilePane
            key={openFile.sessionId}
            sessionId={openFile.sessionId}
            requested={openFile.requested}
            view={openFile.view}
            // A settled turn may have rewritten the file it is showing.
            refreshKey={conversation.settledTurns}
            conversation={conversationColumn}
            onOpenExternally={openFileExternally}
            onClose={closeFile}
          />
        </Suspense>
      )}

      {openArtifact &&
        openArtifact.sessionId === activeId &&
        shownArtifact &&
        shownArtifact !== 'gone' &&
        screen === 'conversation' &&
        inSessionPlace && (
          <Suspense fallback={null}>
            <ArtifactPane
              key={openArtifact.sessionId}
              entry={shownArtifact.entry}
              shownId={openArtifact.pinnedId}
              conversation={conversationColumn}
              onSelect={selectArtifactVersion}
              onClose={closeArtifact}
              onOpenInBrowser={openArtifactInBrowserPane}
              focusOnOpen={openArtifact.focusOnOpen}
              onOpenFocused={artifactOpenFocused}
            />
          </Suspense>
        )}

      {modelOpen && modelAvailable && inSessionPlace && (
        <Suspense fallback={null}>
          <ModelPane
            engine={modelEngine}
            dark={darkMode}
            onClose={toggleModel}
            onExamplePrompt={fillComposer}
            onSendEdit={sendModelEdit}
            replying={turnOpen && modelSessionId === conversationId}
            conversation={conversationColumn}
          />
        </Suspense>
      )}

      {/* Last in the row, so the web page is at the window's own right edge.

        Unlike every other column here, what this one reserves is a hole for a NATIVE view the
        main process draws in front of the renderer. It is therefore mounted only on the
        conversation screen - the artifacts and customize screens take the whole pane and a web
        page floating over them would be unreachable - and it is told to stand down while the
        drop overlay is up, which is drawn in the React tree and so would be behind it. */}
      {browserOpen && browserAvailable && screen === 'conversation' && inSessionPlace && (
        <Suspense fallback={null}>
          <BrowserPane
            sessionId={activeId}
            suspended={drop.over || (panelShown && !panelDocked)}
            conversation={studioContainer}
            historyEnabled={
              !opening && conversation.session && !temporaryChat ? conversation.session.historyEnabled === true : null
            }
            onHistory={onHistory}
            agentTurn={turnOpen}
          />
        </Suspense>
      )}
      {/* Last in the document, so Tab from the composer reaches Undo while the toast is open. */}
      <TemporaryChatToast {...temporaryLeave} />
    </Box>
  );
}
