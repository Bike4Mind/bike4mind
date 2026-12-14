import { premiumWorkspaceSurfaces } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated';
import ConfirmActionModal from '@client/app/components/ConfirmActionModal';
import CopyTextButton from '@client/app/components/Session/CopyTextButton';
import { chatActionButtonSx } from '@client/app/components/Session/chatActionButtonSx';
import { messageMetaChipSx } from '@client/app/components/Session/messageMetaChipSx';
import DownloadMenu, { ReplyDownloadMenuItems } from '../common/DownloadMenu';
import BottomSheet, { BottomSheetHeader } from '../common/BottomSheet';
import PromptReplies from '@client/app/components/Session/PromptReplies';
import RapidReplyBubble from '@client/app/components/Session/RapidReplyBubble';
import ReasoningDisclosure from '@client/app/components/Session/AgentExecution/ReasoningDisclosure';
import AutoRouteBadge from '@client/app/components/Session/AgentExecution/AutoRouteBadge';
import FallbackModelNote from '@client/app/components/Session/FallbackModelNote';
import UserPrompt from '@client/app/components/Session/UserPrompt';
import PromptAuthor from './PromptAuthor';
import ResearchModeResponseDisplay from '@client/app/components/Session/ResearchModeResponseDisplay';
import { parametersForResult } from '@client/app/components/Session/researchModeResults';
import { useSessions, useWorkBenchFiles, useWorkBenchActions } from '@client/app/contexts/SessionsContext';
import { useUser } from '@client/app/contexts/UserContext';
import {
  IChatHistoryItem,
  SettingKey,
  ELISION_PUBLISH_BODY,
  ANSWER_DIAGNOSIS_TITLE,
  stripSearchResultCardFences,
} from '@bike4mind/common';
import { elidedReplyWarning } from '@bike4mind/server-utils/app/utils/artifactParser';
import DeleteOutline from '@mui/icons-material/DeleteOutline';
import { Menu, MenuItem, MenuList, ListItemDecorator } from '@mui/joy';
import Box from '@mui/joy/Box';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import MenuButton from '@mui/joy/MenuButton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import Chip from '@mui/joy/Chip';
import React, { lazy, memo, useCallback, useEffect, useMemo, useState, Suspense } from 'react';

const TavernArtifactRenderer = lazy(() => import('../tavern/TavernArtifactRenderer'));
import { useForkSession, useGetSession, useSnipSession } from '@client/app/hooks/data/sessions';
import { getWorkspaceSurface, type WorkspaceSurface } from '@bike4mind/common';
import { surfaceRouteExists, useWorkspacePresenter, useWorkspaceTargets } from '@client/app/hooks/useWorkspaceTargets';
import WorkspaceTargetMenuItems from '@client/app/components/Session/WorkspaceTargetMenuItems';
import Refresh from '@mui/icons-material/Refresh';
import { useLLM } from '@client/app/contexts/LLMContext';
import CodeIcon from '@mui/icons-material/Code';
import ForkRightIcon from '@mui/icons-material/ForkRight';
import StartIcon from '@mui/icons-material/Start';
import BugReportOutlinedIcon from '@mui/icons-material/BugReportOutlined';
import { useNavigate } from '@tanstack/react-router';
import BugReportModal from '@client/app/components/BugReportModal';
import { buildUnsavedTurnState } from '@client/app/utils/feedbackReportTurn';
import EditNoteIcon from '@mui/icons-material/EditNote';
import { CorrectionComposer } from './CorrectionComposer';
import { useSessionExportActionsDisabled } from './SessionExportActionsContext';
import { useSessionReadOnly } from './SessionReadOnlyContext';
import { useSubscribeChatCompletion } from '@client/app/hooks/useSubscribeChatCompletion';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useGetFabFilesByQuestId } from '@client/app/hooks/data/fabFiles';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { feedbackSessionQueryKey, useGetFeedbackBySessionId } from '@client/app/hooks/data/feedback';
import { isOptimisticId, SendMessageOptions } from '@client/app/utils/llm';
import SaveIcon from '@mui/icons-material/Save';
import AddIcon from '@mui/icons-material/Add';
import { DataLakeIcon, DATA_LAKE } from '@client/app/components/datalake/dataLakeBranding';
import { useSendToDataLakeStore } from '@client/app/stores/useSendToDataLakeStore';
import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import { usePromptMetaInspector } from '@client/app/components/Session/PromptMetaInspector';
import { AnswerFeedbackPrompt } from '@client/app/components/Session/AnswerFeedbackPrompt';
import ProductionSuggestionCard from '@client/app/components/Studio/productions/ProductionSuggestionCard';
import HiveIcon from '@mui/icons-material/Hive';
import FingerprintIcon from '@mui/icons-material/Fingerprint';
import { copyTextWithToast } from '@client/app/utils/copyToClipboard';
import ContextBreakdownModal from '@client/app/components/Session/ContextBreakdownModal';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import DonutSmallIcon from '@mui/icons-material/DonutSmall';
import ContentPreviewModal from '@client/app/components/ProfileModal/ContentPreviewModal';
import ArticleIcon from '@mui/icons-material/Article';
import { useSettingsFromServer } from '@client/app/hooks/data/settings';
import EditIcon from '@mui/icons-material/Edit';
import CreditIcon from '@client/app/components/svgs/icons/CreditIcon';
import { answerCostUnit, formatAnswerCost, formatAnswerCostAmount } from '@client/app/utils/formatCredits';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { answerCostBreakdown, formatCostParts } from '@client/app/utils/answerCostBreakdown';
import { getToolDisplayName } from '@client/app/utils/toolMapping';
import { APP_NAME } from '@client/config/general';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import SaveAltIcon from '@mui/icons-material/SaveAlt';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ShareOutlinedIcon from '@mui/icons-material/ShareOutlined';
import { usePublishShare } from '@client/app/hooks/usePublishShare';
import { findPublishedByReply, replyPublisher } from '@client/app/utils/publishApi';
import { useSelectedAccount } from '@client/app/components/Credits/AccountSelector';
import PushPinIcon from '@mui/icons-material/PushPin';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import { useGetQuest, useUpdateQuest } from '@client/app/hooks/data/quests';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { extractReplies } from '@bike4mind/server-utils/shared/replyUtils';
import { detectChatContentType } from '@client/app/utils/contentTypes';
import { saveToFileAndWorkbench } from '@client/app/utils/fabFileUtils';
import ToolsUsed from '@client/app/components/Session/ToolsUsed';
import { useMessageEditMode } from '@client/app/hooks/useMessageEditMode';
import { answeringModelLabel } from '@client/app/utils/answeringModel';

const ModelChip: React.FC<{ displayName: string; replaces?: string }> = ({ displayName, replaces }) => {
  // The only item in the footer with no natural width limit: model names run from "GPT-4.1"
  // to a long vendor string, and on a phone one of those pushes the row onto a second line
  // or crowds out the actions opposite it. Capped and ellipsized. The tooltip appears only on a
  // redirected reply, to name the model it replaced; a phone has no hover, but the label itself
  // already names the model that answered.
  const chip = (
    <Chip
      data-testid="message-model-chip"
      className="model-chip-web"
      size="sm"
      variant="soft"
      sx={theme => ({
        ...messageMetaChipSx(theme),
        minWidth: 0,
        maxWidth: { xs: '110px', sm: '220px' },
        '& .MuiChip-label': {
          display: 'block',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        },
      })}
    >
      {displayName}
    </Chip>
  );
  return replaces ? (
    <Tooltip data-testid="message-model-chip-replaces-tooltip" title={`Replaces ${replaces}`}>
      {chip}
    </Tooltip>
  ) : (
    chip
  );
};

// The phone actions sheet: rows tall enough for a finger, no frame of their own inside the sheet.
// Icon slot, icon and text sizes match the plus menu's sheet (AttachFileButton plusMenuListSx).
const ACTIONS_SHEET_LIST_SX = {
  '--ListItem-minHeight': '44px',
  '--List-padding': '0px',
  '--ListItemDecorator-size': '30px',
  '--Icon-fontSize': '18px',
  fontSize: '14px',
  boxShadow: 'none',
  backgroundColor: 'transparent',
} as const;

const DeleteMessageModal = ({
  onConfirmDelete,
  onCancelDelete,
}: {
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}) => {
  const title = 'Delete Message?';
  const description = 'Are you sure you want to delete this message? This action cannot be undone.';

  return (
    <ConfirmActionModal
      title={title}
      description={description}
      onGoBackward={onCancelDelete}
      onGoForward={onConfirmDelete}
      forwardButtonText="Delete"
      backwardButtonText="Cancel"
    />
  );
};

export interface ContentProps {
  sessionId: string;
  messageData: IChatHistoryItem;
  index: number;
  mode?: string;
  onDelete: (messageData: IChatHistoryItem) => void;
  onPinToggle: (messageData: IChatHistoryItem) => void;
  onSendMessage: (messageData: Partial<IChatHistoryItem>, options: SendMessageOptions) => Promise<void>;
  isLastMessage: boolean;
  model: string;
  totalMessages: number;
  isExpanded?: boolean;
  chatCompletion?: ReturnType<typeof useSubscribeChatCompletion>['chatCompletion'];
  canUseAdminTools: boolean;
}

// TODO: support mode
const MessageContent: React.FC<ContentProps> = memo(
  ({
    messageData,
    index,
    onDelete,
    onPinToggle,
    onSendMessage,
    isLastMessage,
    sessionId,
    totalMessages,
    chatCompletion,
    canUseAdminTools,
  }) => {
    const { currentUser } = useUser();
    const queryClient = useQueryClient();
    const { data: modelInfoRepo } = useModelInfo();
    const forkSession = useForkSession();
    const { data: sourceSession } = useGetSession(sessionId);
    const { current: currentWorkspace, copyTargets: forkTargets } = useWorkspaceTargets(sourceSession);
    const presentWorkspace = useWorkspacePresenter();
    // Destination picked from "Fork into"; null = the source's own workspace (a plain fork).
    const [forkTarget, setForkTarget] = useState<WorkspaceSurface | null>(null);
    const snipSession = useSnipSession();
    const updateQuest = useUpdateQuest(queryClient);
    const { currentSession, setCurrentSession } = useSessions();
    const workBenchFiles = useWorkBenchFiles(sessionId);
    const { setWorkBenchFiles } = useWorkBenchActions();
    const [fetchQuestEnabled, setFetchQuestEnabled] = useState(false);
    const { data: fetchedQuest, isLoading: isFetchingQuest } = useGetQuest(
      sessionId,
      messageData.id!,
      fetchQuestEnabled
    );
    // Fetch message-level files for this quest. The hook itself guards against
    // optimistic placeholder ids, so the caller only needs to gate on whether the
    // message actually has files to fetch.
    const { data: questFiles = [] } = useGetFabFilesByQuestId(messageData.id!, {
      enabled: !!messageData.fabFileIds?.length,
    });
    // A turn whose send failed keeps its optimistic id (createOptimisticQuest rewrites the bubble
    // to status 'done' without ever persisting it), so the action row renders for a message the
    // server has no row for. The report itself is still worth filing - it just cannot be anchored
    // to a quest, so it is submitted and labelled as a notebook-level report instead of silently
    // sending a questId that resolveFeedbackContext drops (feedbackContext.ts).
    const isPersistedMessage = !isOptimisticId(messageData.id);
    const unsavedTurnState = useMemo(
      () => (isPersistedMessage ? undefined : buildUnsavedTurnState(messageData)),
      // eslint-disable-next-line react-hooks/exhaustive-deps -- only these fields feed the turn state
      [isPersistedMessage, messageData.id, messageData.type, messageData.reply, messageData.promptMeta?.finishReason]
    );
    // Backs the persistent Report button's "already reported" state and the in-thread
    // "Reported" annotation - see hooks/data/feedback.ts for why this is safe to call once per
    // rendered message.
    const { data: sessionFeedback = [], isLoading: isFeedbackLoading } = useGetFeedbackBySessionId(sessionId);
    const isReported = useMemo(
      () => isPersistedMessage && sessionFeedback.some(item => item.questId === messageData.id),
      [isPersistedMessage, sessionFeedback, messageData.id]
    );
    const researchMode = useLLM(state => state.researchMode);
    const setLLM = useLLM(state => state.setLLM);

    const handleSaveAsFile = useCallback(
      async (messageData: IChatHistoryItem) => {
        if (!messageData.replies?.[0]) return;

        const content = extractReplies(messageData)[0];
        const contentType = detectChatContentType(content);

        try {
          const fileName = `saved_reply_${Date.now()}.${contentType === 'Markdown' ? 'md' : 'txt'}`;
          const newWorkBenchFiles = await saveToFileAndWorkbench(
            contentType,
            fileName,
            content,
            workBenchFiles,
            sessionId,
            currentSession
          );

          setWorkBenchFiles(sessionId, newWorkBenchFiles);

          if (currentSession) {
            const knowledgeIds = newWorkBenchFiles.map(f => f.id);
            const updatedSession = { ...currentSession, knowledgeIds };
            setCurrentSession(updatedSession);
          }

          // Toast is shown by saveToFileAndWorkbench with the renamed filename
        } catch (error) {
          console.error('Error saving file:', error);
          toast.error('Failed to save file');
        }
      },
      [workBenchFiles, setWorkBenchFiles, currentSession, setCurrentSession, sessionId]
    );

    // Opens the app-level Send-to-Data-Lake modal (singleton in ProviderBundle) for one reply.
    const openSendToDataLake = useSendToDataLakeStore(s => s.open);
    const { isFeatureEnabled } = useAdminSettingsCache();

    const handleSendReplyToDataLake = useCallback(
      (messageData: IChatHistoryItem) => {
        const content = extractReplies(messageData)[0];
        if (!content) return;
        const isMd = detectChatContentType(content) === 'Markdown';
        openSendToDataLake({
          content,
          fileName: `reply_${messageData.id ?? 'message'}.${isMd ? 'md' : 'txt'}`,
          mimeType: isMd ? 'text/markdown' : 'text/plain',
          sourceLabel: 'reply',
        });
      },
      [openSendToDataLake]
    );

    const [showSyntaxHighlight, setShowSyntaxHighlight] = useState<boolean>(false);
    const [showDeleteMessageModal, setShowDeleteMessageModal] = useState<boolean>(false);
    const [showForkModal, setShowForkModal] = useState<boolean>(false);
    const [showContextBreakdown, setShowContextBreakdown] = useState<boolean>(false);
    const [showSnipModal, setShowSnipModal] = useState<boolean>(false);
    const [messageToDelete, setMessageToDelete] = useState<IChatHistoryItem | null>(null);
    const [isMobile, setIsMobile] = useState<boolean>(false);
    const navigate = useNavigate();
    const openPromptMetaInspector = usePromptMetaInspector(state => state.setPromptMeta);
    const { settings: userSettings } = useUserSettings();
    const contextBreakdownAvailable = !!messageData.id && userSettings.contextTelemetryLevel !== 'none';
    const triggerEdit = useMessageEditMode(s => s.triggerEdit);
    const readOnly = useSessionReadOnly();
    const exportActionsDisabled = useSessionExportActionsDisabled();

    const [isBugReportModalOpen, setIsBugReportModalOpen] = useState(false);
    const [isCorrecting, setIsCorrecting] = useState(false);
    const [isSubmittingCorrection, setIsSubmittingCorrection] = useState(false);
    const [showBlogPreviewModal, setShowBlogPreviewModal] = useState(false);
    const [blogPreviewContent, setBlogPreviewContent] = useState<string>('');
    const [blogPreviewTitle, setBlogPreviewTitle] = useState<string>('');
    const [blogPreviewSummary, setBlogPreviewSummary] = useState<string>('');
    const [blogPreviewTags, setBlogPreviewTags] = useState<string[]>([]);
    const { data: serverSettings } = useSettingsFromServer();

    const adminSettings = useMemo(
      () =>
        (serverSettings || []).reduce(
          (acc, setting) => {
            acc[setting.settingName] = setting.settingValue;
            return acc;
          },
          {} as Record<SettingKey, string>
        ),
      [serverSettings]
    );

    const handleOpenBugReportModal = useCallback(() => {
      setIsBugReportModalOpen(true);
    }, []);

    const handlePreviewAsBlog = useCallback(
      (message: IChatHistoryItem) => {
        const replyText = message.replies?.[0] || message.reply || '';
        setBlogPreviewContent(replyText);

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
      },
      [currentSession]
    );

    const handleCloseBugReportModal = useCallback(() => {
      setIsBugReportModalOpen(false);
    }, []);

    // Refreshes the session-scoped feedback read so the "Reported" annotation appears without
    // waiting for staleTime to elapse.
    const handleReportSubmitted = useCallback(() => {
      queryClient.invalidateQueries({ queryKey: feedbackSessionQueryKey(sessionId, currentUser?.id) });
    }, [queryClient, sessionId, currentUser?.id]);

    // One element rendered into both the desktop and mobile action rows. They were byte-identical
    // copies; keeping them as one is what stops the next edit from landing on only one of them.
    const reportButton = (
      <Tooltip
        title={
          isReported
            ? 'You already reported this message'
            : isPersistedMessage
              ? 'Report an issue with this message'
              : 'Report an issue with this notebook'
        }
      >
        <IconButton
          data-testid="message-report-btn"
          variant="plain"
          color={isReported ? 'warning' : 'neutral'}
          size="sm"
          onClick={handleOpenBugReportModal}
          sx={theme => ({
            ...chatActionButtonSx,
            // The theme overrides warning.softColor but leaves Joy's own plainColor in
            // place, so a plain warning icon is a different orange from the soft chips.
            // Reported state is carried by this glyph alone, so take the chip's colour.
            ...(isReported
              ? {
                  '--Icon-color': theme.vars.palette.warning.softColor,
                  // Full strength while the rest of the row rests at half: this one is
                  // reporting a state, not just offering an action.
                  opacity: 1,
                }
              : {}),
          })}
        >
          <BugReportOutlinedIcon />
        </IconButton>
      </Tooltip>
    );

    useEffect(() => {
      // Check if the device is mobile
      const handleResize = () => {
        setIsMobile(window.innerWidth < 768);
      };
      handleResize(); // Initial check on mount
      window.addEventListener('resize', handleResize);
      return () => {
        window.removeEventListener('resize', handleResize);
      };
    }, []);

    const handleOpenPromptMetaInspector = useCallback(() => {
      // If we don't have promptMeta, trigger fetching the complete quest from the API
      if (!messageData.id || !sessionId) return;

      // Check if we already have the fetched quest data
      if (fetchedQuest?.promptMeta) {
        // Add quest timestamps to existing promptMeta
        const promptMetaWithTimestamps = {
          ...fetchedQuest.promptMeta,
          createdAt: fetchedQuest.createdAt,
          updatedAt: fetchedQuest.updatedAt,
          turnTiming: fetchedQuest.turnTiming,
        };
        openPromptMetaInspector(promptMetaWithTimestamps, fetchedQuest.replies || null);
        return;
      }

      // Enable fetching if not already enabled
      if (!fetchQuestEnabled) {
        setFetchQuestEnabled(true);
        return;
      }

      // If we have fetched quest but no promptMeta, create a basic one
      if (fetchedQuest) {
        const questPromptMeta = {
          questId: fetchedQuest.id,
          promptId: fetchedQuest.id,
          prompt: fetchedQuest.prompt,
          timestamp: fetchedQuest.timestamp,
          session: {
            id: sessionId,
            userId: currentSession?.userId || 'unknown',
          },
          type: fetchedQuest.type,
          status: fetchedQuest.status,
          creditsUsed: fetchedQuest.creditsUsed,
          createdAt: fetchedQuest.createdAt,
          updatedAt: fetchedQuest.updatedAt,
          turnTiming: fetchedQuest.turnTiming,
        };
        openPromptMetaInspector(questPromptMeta, fetchedQuest.replies || null);
      }
    }, [messageData.id, sessionId, fetchedQuest, fetchQuestEnabled, openPromptMetaInspector, currentSession]);

    // Use files fetched from the quest API instead of getMessageFiles
    const messageFiles = questFiles;

    // Subscribe to the async upload content-moderation scan result so a sent-message
    // image's "Scanning" placeholder flips live to the real image or the blocked
    // message once the scan resolves. Scoped to this message's own quest-files query,
    // and only invalidated when the event actually concerns one of this message's files.
    const { subscribeToAction } = useWebsocket();
    useEffect(() => {
      const unsubscribe = subscribeToAction('image_moderation_status', async msg => {
        if (msg.action !== 'image_moderation_status') return;
        if (!messageData.fabFileIds?.includes(msg.fabFileId)) return;

        queryClient.invalidateQueries({ queryKey: fabFileKeys.quest(messageData.id!) });
      });

      return () => {
        unsubscribe();
      };
    }, [subscribeToAction, queryClient, messageData.id, messageData.fabFileIds]);

    // Auto-open inspector when quest is fetched
    useEffect(() => {
      if (fetchQuestEnabled && fetchedQuest && !isFetchingQuest) {
        if (fetchedQuest.promptMeta) {
          // Add quest timestamps to existing promptMeta
          const promptMetaWithTimestamps = {
            ...fetchedQuest.promptMeta,
            createdAt: fetchedQuest.createdAt,
            updatedAt: fetchedQuest.updatedAt,
            turnTiming: fetchedQuest.turnTiming,
          };
          openPromptMetaInspector(promptMetaWithTimestamps, fetchedQuest.replies || null);
        } else {
          // Create basic promptMeta if none exists
          const questPromptMeta = {
            questId: fetchedQuest.id,
            promptId: fetchedQuest.id,
            prompt: fetchedQuest.prompt,
            timestamp: fetchedQuest.timestamp,
            session: {
              id: sessionId,
              userId: currentSession?.userId || 'unknown',
            },
            type: fetchedQuest.type,
            status: fetchedQuest.status,
            creditsUsed: fetchedQuest.creditsUsed,
            createdAt: fetchedQuest.createdAt,
            updatedAt: fetchedQuest.updatedAt,
            turnTiming: fetchedQuest.turnTiming,
          };
          openPromptMetaInspector(questPromptMeta, fetchedQuest.replies || null);
        }
        setFetchQuestEnabled(false); // Reset for next time
      }
    }, [fetchQuestEnabled, fetchedQuest, isFetchingQuest, openPromptMetaInspector, sessionId, currentSession]);

    const toggleSyntaxHighlight = useCallback(() => {
      setShowSyntaxHighlight(prev => !prev);
    }, []);

    const onConfirmDelete = () => {
      if (messageToDelete) {
        onDelete(messageToDelete);
      }
      setShowDeleteMessageModal(false);
    };

    const onCancelDelete = () => {
      setShowDeleteMessageModal(false);
    };

    const handleDelete = useCallback((messageData: IChatHistoryItem) => {
      setShowDeleteMessageModal(true);
      setMessageToDelete(messageData);
    }, []);

    const handleFork = async (messageData: IChatHistoryItem) => {
      if (!messageData.id) return;

      try {
        const target = forkTarget && forkTarget.id !== currentWorkspace?.id ? forkTarget : null;
        const data = await forkSession.mutateAsync({
          sessionId,
          messageId: messageData.id,
          ...(target ? { targetSurface: target.id } : {}),
        });
        // Open the fork in its home workspace; an unregistered or unshipped one keeps the notebook route.
        const registered = getWorkspaceSurface(data?.surface, premiumWorkspaceSurfaces);
        const home = registered && presentWorkspace(registered);
        if (home && surfaceRouteExists(home) && data?.id) navigate({ href: home.sessionHref(data.id) });
        else navigate({ to: '/notebooks/$id', params: { id: data?.id || '' } });
      } catch (error) {
        console.log(error);
      }
      setShowForkModal(false);
      setForkTarget(null);
    };

    // Rendered in both message-bubble variants below.
    const forkMenuItems =
      forkTargets.length > 1 ? (
        <WorkspaceTargetMenuItems
          label="Fork into"
          targets={forkTargets}
          currentId={currentWorkspace?.id}
          testIdPrefix="message-menu-fork-into"
          onSelect={target => {
            setForkTarget(target);
            setShowForkModal(true);
          }}
        />
      ) : (
        <MenuItem data-testid="message-menu-fork" onClick={() => setShowForkModal(true)}>
          <ListItemDecorator>
            <ForkRightIcon />
          </ListItemDecorator>
          Fork Notebook
        </MenuItem>
      );

    const handleSnip = async (messageData: IChatHistoryItem) => {
      if (!messageData.id) return;

      try {
        const data = await snipSession.mutateAsync({ sessionId, messageId: messageData.id });
        navigate({ to: '/notebooks/$id', params: { id: data?.id || '' } });
      } catch (e) {
        console.log(e);
      }
      setShowSnipModal(false);
    };

    const isExpandable = !isLastMessage;

    const isProcessingPrompt = !['done', 'stopped'].includes(messageData.status || '');

    // Stripped here, at the read boundary, so every consumer below (Copy button, Download menu,
    // publish/share markdown) never sees raw b4m_cards fence JSON - only the reply renderer
    // (PromptReplies.tsx) intercepts the fence to render cards instead.
    const extractedReplies = useMemo(
      () =>
        extractReplies(messageData).map(reply => stripSearchResultCardFences(reply, messageData.promptMeta?.citables)),
      [messageData]
    );

    // Publish-and-share: snapshot this reply to a public /p/r URL + social bar.
    const { publishAndShare: publishAndShareReply, modal: shareModal } = usePublishShare();
    // Active account-switcher org (null in personal context). Enables the dialog's Team option
    // and org-scoped publishing; the server re-validates membership before trusting it.
    const selectedAccount = useSelectedAccount(s => s.selectedAccount);
    const activeOrg = selectedAccount && !selectedAccount.personal ? selectedAccount : null;
    // Only offer Team for the org the server will accept: checkScopePermission gates org
    // publishing on user.organizationId, so a multi-org member who selected a different (still
    // valid) org would be offered Team but 403 on publish. Gate the option on the match so the
    // UI never invites a rejected action (fails closed either way).
    const teamOrg = activeOrg && String(activeOrg.id) === String(currentUser?.organizationId) ? activeOrg : null;
    const hasShareableReply = !!(extractedReplies[0] || messageData.reply);

    // Correct-and-retry. Deliberately NOT the existing `isRetry` path: that re-runs this same quest
    // in place and overwrites its reply, whereas a correction has to leave the flawed answer intact
    // so the pair (what it said, what was wrong, what it said next) survives to be read back.
    const handleSubmitCorrection = useCallback(
      async (correction: string) => {
        if (!messageData.id) return;
        setIsSubmittingCorrection(true);
        try {
          await onSendMessage({ prompt: correction }, { correctsQuestId: messageData.id });
          setIsCorrecting(false);
        } catch {
          // handleLLMCommand already toasted the failure and rethrew. Swallow it here so a failed
          // send is not also an unhandled rejection, and leave the composer open holding the
          // user's text so they can retry without retyping it.
        } finally {
          setIsSubmittingCorrection(false);
        }
      },
      [messageData.id, onSendMessage]
    );

    const handleCancelCorrection = useCallback(() => setIsCorrecting(false), []);

    // Only offered on a turn that actually produced an answer and was persisted: there is nothing
    // to correct on a turn still running, and an optimistic id is not a link anything can resolve.
    const canCorrect = !readOnly && isPersistedMessage && !isProcessingPrompt && hasShareableReply;

    const correctAndRetryButton = canCorrect ? (
      <Tooltip title="Tell the assistant what was wrong and get a corrected answer">
        <IconButton
          data-testid="message-correct-retry-btn"
          variant="plain"
          color={isCorrecting ? 'primary' : 'neutral'}
          size="sm"
          onClick={() => setIsCorrecting(open => !open)}
          sx={{
            ...chatActionButtonSx,
            // Full strength while the composer is open, like the reported glyph: the row
            // rests at half, and this one is reporting a state rather than offering an action.
            ...(isCorrecting ? { opacity: 1 } : {}),
          }}
        >
          <EditNoteIcon />
        </IconButton>
      </Tooltip>
    ) : null;

    const handleShareReply = useCallback(() => {
      if (!messageData.id || !sessionId) return;
      const replyId = messageData.id;
      const markdown = extractedReplies[0] || messageData.reply || undefined;
      void publishAndShareReply({
        publish: replyPublisher({ sessionId, messageId: messageData.id, orgId: teamOrg?.id }),
        resolvePublished: () => findPublishedByReply(replyId),
        policySource: { sessionId },
        ...(teamOrg ? { orgOption: { label: 'Team', hint: `Members of ${teamOrg.name}` } } : {}),
        title: messageData.prompt?.slice(0, 80) || (APP_NAME ? `Shared from ${APP_NAME}` : 'Shared reply'),
        markdown,
        // Sharing a REPLY snapshots its markdown including any <artifact> body, so this surface can
        // put an elided artifact behind a public /p/ link exactly like the artifact surfaces can - and
        // it sits directly below the amber banner that says so. Gated on the same signal: the server
        // verdict when it survived, otherwise a local scan of the markdown, which still catches the
        // placeholder-comment class (the reference scans are type-gated and the type is unknown here).
        ...(elidedReplyWarning(messageData.promptMeta, markdown) ? { incompleteWarning: ELISION_PUBLISH_BODY } : {}),
      });
    }, [
      messageData.id,
      messageData.prompt,
      messageData.reply,
      messageData.promptMeta,
      sessionId,
      extractedReplies,
      teamOrg,
      publishAndShareReply,
    ]);

    // One element in both action rows, like reportButton above. Icon-only: the row is
    // otherwise all icons, and a solid CTA under every single reply outshouted them.
    const shareButton = (
      <Tooltip title="Publish & Share">
        <IconButton
          data-testid="message-publish-share-btn"
          aria-label="Publish & Share"
          variant="plain"
          color="neutral"
          size="sm"
          onClick={handleShareReply}
          sx={chatActionButtonSx}
        >
          <ShareOutlinedIcon />
        </IconButton>
      </Tooltip>
    );

    // Get friendly model name from modelInfo repository
    const getModelDisplayName = (modelName: string): string => {
      if (!modelInfoRepo) return modelName;
      const modelInfo = modelInfoRepo.find(m => m.id === modelName);
      return modelInfo?.name || modelName;
    };

    const costParts = answerCostBreakdown(messageData.promptMeta, getToolDisplayName);
    const answeringModel = answeringModelLabel(
      messageData.promptMeta,
      getModelDisplayName,
      messageData.type === 'error'
    );

    // The More options entries, shared by the desktop menu and the phone actions sheet so the two
    // cannot drift. Delete stays apart: the sheet lists Report before it.
    const moreOptionsItems = (
      <>
        {!readOnly && (
          <MenuItem
            data-testid="message-menu-edit"
            onClick={() => {
              if (messageData.prompt) {
                triggerEdit(messageData.id!, 'prompt');
              } else {
                triggerEdit(messageData.id!, 'reply');
              }
            }}
          >
            <ListItemDecorator>
              <EditIcon />
            </ListItemDecorator>
            Edit
          </MenuItem>
        )}
        <MenuItem onClick={handleOpenPromptMetaInspector}>
          <ListItemDecorator>
            <HiveIcon />
          </ListItemDecorator>
          {ANSWER_DIAGNOSIS_TITLE}
        </MenuItem>
        {/* An optimistic id names no quest, so there is nothing for support to look up. */}
        {messageData.id && isPersistedMessage && (
          <MenuItem
            data-testid="message-copy-turn-id-btn"
            onClick={() => messageData.id && copyTextWithToast(messageData.id, 'Turn ID copied')}
          >
            <ListItemDecorator>
              <FingerprintIcon />
            </ListItemDecorator>
            Copy turn ID
          </MenuItem>
        )}
        {contextBreakdownAvailable && (
          <MenuItem data-testid="message-context-breakdown-btn" onClick={() => setShowContextBreakdown(true)}>
            <ListItemDecorator>
              <DonutSmallIcon />
            </ListItemDecorator>
            Context
          </MenuItem>
        )}
        {!readOnly && (
          <>
            <MenuItem data-testid="message-menu-pin" onClick={() => onPinToggle(messageData)}>
              <ListItemDecorator>{messageData.pinned ? <PushPinIcon /> : <PushPinOutlinedIcon />}</ListItemDecorator>
              {messageData.pinned ? 'Unpin' : 'Pin'}
            </MenuItem>
            {canUseAdminTools && !exportActionsDisabled && (
              <MenuItem onClick={() => handlePreviewAsBlog(messageData)}>
                <ListItemDecorator>
                  <ArticleIcon />
                </ListItemDecorator>
                Publish
              </MenuItem>
            )}
            {!exportActionsDisabled && (
              <>
                {forkMenuItems}
                <MenuItem data-testid="message-menu-quickstart" onClick={() => setShowSnipModal(true)}>
                  <ListItemDecorator>
                    <StartIcon />
                  </ListItemDecorator>
                  Quickstart
                </MenuItem>
              </>
            )}
            <MenuItem
              data-testid="message-menu-try-again"
              onClick={() => onSendMessage(messageData, { isRetry: true })}
            >
              <ListItemDecorator>
                <Refresh />
              </ListItemDecorator>
              Try Again
            </MenuItem>
            <MenuItem
              data-testid="message-menu-reprompt"
              onClick={() => onSendMessage(messageData, { isVariation: true })}
            >
              <ListItemDecorator>
                <AddIcon />
              </ListItemDecorator>
              Re-prompt
            </MenuItem>
          </>
        )}
        <MenuItem onClick={toggleSyntaxHighlight}>
          <ListItemDecorator>
            <CodeIcon />
          </ListItemDecorator>
          Toggle Code View
        </MenuItem>
        {!exportActionsDisabled && (
          <MenuItem data-testid="message-menu-save-as-file" onClick={() => handleSaveAsFile(messageData)}>
            <ListItemDecorator>
              <SaveIcon />
            </ListItemDecorator>
            Save as {detectChatContentType(messageData.replies?.[0] || '')}
          </MenuItem>
        )}
        {!readOnly && !exportActionsDisabled && isFeatureEnabled('EnableDataLakes') && (
          <MenuItem onClick={() => handleSendReplyToDataLake(messageData)} data-testid="message-send-to-datalake">
            <ListItemDecorator>
              <DataLakeIcon />
            </ListItemDecorator>
            Send to {DATA_LAKE}
          </MenuItem>
        )}
      </>
    );
    const deleteMenuItem = !readOnly ? (
      <MenuItem data-testid="message-menu-delete" onClick={() => handleDelete(messageData)} color="danger">
        <ListItemDecorator sx={{ color: 'inherit' }}>
          <DeleteOutline />
        </ListItemDecorator>
        Delete
      </MenuItem>
    ) : null;

    // Phones: every action but Copy lives in a sheet behind the More options button.
    const [actionsSheetOpen, setActionsSheetOpen] = useState(false);
    const [actionsSheetView, setActionsSheetView] = useState<'main' | 'download'>('main');
    const closeActionsSheet = useCallback(() => {
      setActionsSheetOpen(false);
      setActionsSheetView('main');
    }, []);
    // Picking an entry closes the sheet, unless the entry opens a view inside it.
    const closeActionsSheetOnPick = (event: React.MouseEvent) => {
      const item = (event.target as Element).closest('[role="menuitem"]');
      if (item && !item.hasAttribute('data-keeps-sheet-open') && item.getAttribute('aria-disabled') !== 'true') {
        closeActionsSheet();
      }
    };

    return (
      <Stack
        className="message-content-stack"
        sx={{
          gap: 2,
          width: '100%',
          maxWidth: '100%',
          // The rule that used to separate messages carried the space as well as the line;
          // the virtualized row around this adds none of its own.
          ...(index !== 0 && { mt: 6 }),
          px: isMobile ? '0px' : '20px',
          overflow: 'visible',
          // The footer belongs to the reply, and stays out of the way until the pointer is
          // over it: this Stack spans the reply, the footer and the gap between them, so
          // crossing that gap keeps it open. Opacity rather than display, so the row holds
          // its space and the thread never reflows under the cursor. Buttons keep their own
          // 50%/100% treatment on top of this, since that lives on a different element.
          // Gated on a real pointer rather than a breakpoint - a touch device has no hover
          // to reveal anything with, and there the rows stay visible.
          '@media (hover: hover)': {
            // Only older messages hide their footer. The newest one keeps its actions and
            // metadata on screen: it is the reply most likely to be acted on, and it is what
            // teaches the pattern - a reader who never hovers would otherwise never learn
            // the row exists.
            ...(!isLastMessage && {
              '& .action-buttons-web, & .message-info': {
                opacity: 0,
                transition: 'opacity 200ms ease-out',
              },
              '&:hover, &:focus-within': {
                '& .action-buttons-web, & .message-info': { opacity: 1 },
              },
              // Inverse of the row it stands in for.
              '& .reported-badge': { opacity: 1, transition: 'opacity 200ms ease-out' },
              '&:hover .reported-badge, &:focus-within .reported-badge': { opacity: 0 },
              // The prompt owns its own edit affordance, so hovering it must not also summon
              // the reply's row. It precedes the footer in the stack, so a sibling rule can
              // undo the reveal above; it outranks it on specificity.
              '& .user-prompt-block:hover ~ .message-footer': {
                '& .action-buttons-web, & .message-info': { opacity: 0 },
                '& .reported-badge': { opacity: 1 },
              },
            }),
          },
        }}
        data-testid={`message-${messageData.id}`}
      >
        {showDeleteMessageModal && (
          <DeleteMessageModal onConfirmDelete={onConfirmDelete} onCancelDelete={onCancelDelete} />
        )}
        {shareModal}
        {showContextBreakdown && messageData.id && (
          <ContextBreakdownModal
            questId={messageData.id}
            open={showContextBreakdown}
            onClose={() => setShowContextBreakdown(false)}
          />
        )}
        {showForkModal && (
          <ConfirmActionModal
            className="session-middle-fork-modal"
            title="Fork Notebook from this Message?"
            description={
              forkTarget && forkTarget.id !== currentWorkspace?.id
                ? `Are you sure you want to fork a new notebook from this message into ${forkTarget.label}?`
                : 'Are you sure you want to fork a new notebook from this message?'
            }
            onGoBackward={() => {
              setShowForkModal(false);
              setForkTarget(null);
            }}
            onGoForward={() => {
              handleFork(messageData);
            }}
            forwardButtonText="Confirm"
            backwardButtonText="Cancel"
            loading={forkSession.isPending}
          />
        )}
        {showSnipModal && (
          <ConfirmActionModal
            className="session-middle-snip-modal"
            title="Quickstart Notebook from this Message?"
            description="Are you sure you want to quickstart a notebook from this message?"
            onGoBackward={() => setShowSnipModal(false)}
            onGoForward={() => {
              handleSnip(messageData);
            }}
            forwardButtonText="Confirm"
            backwardButtonText="Cancel"
            loading={snipSession.isPending}
          />
        )}
        {messageData.prompt && (
          <PromptAuthor senderId={messageData.promptMeta?.session?.userId}>
            <UserPrompt
              prompt={messageData.prompt}
              messageFiles={messageFiles}
              onEdit={readOnly ? undefined : prompt => onSendMessage({ ...messageData, prompt }, { isRetry: true })}
              onSendMessage={onSendMessage}
              messageId={messageData.id}
            />
          </PromptAuthor>
        )}
        {/* Rapid reply - the instant acknowledgement, above the streaming reply body
            it precedes. Only the streaming message is handed a chatCompletion. */}
        {chatCompletion && <RapidReplyBubble chatCompletion={chatCompletion} />}
        {/* Auto-route notice. Sits above the reply body (not in the footer chip
            row) so the user reads it before internalizing the agent-style answer -
            false-positive remediation via Dismiss is more discoverable that way.
            Covers both the classifier upgrade and the rule-based complexity reroute. */}
        {(messageData.routingSource === 'classifier' || messageData.routingSource === 'complexity') && (
          <AutoRouteBadge source={messageData.routingSource} />
        )}
        {/* An error turn has no answer to attribute; recovery paths can leave the record behind. */}
        {messageData.type !== 'error' && <FallbackModelNote fallbackInfo={messageData.fallbackInfo ?? undefined} />}
        {/* Conditional rendering: Research Mode vs Standard Response */}
        {messageData.researchModeResults && messageData.researchModeResults.length > 0 ? (
          <ResearchModeResponseDisplay
            quest={messageData}
            configurations={researchMode?.configurations || []}
            results={messageData.researchModeResults}
            getModelDisplayName={getModelDisplayName}
            onExport={results => {
              console.log('Research Mode results exported:', results);
            }}
            onDeselectResponse={async () => {
              // Reset the message to show all research results again
              if (messageData.id) {
                try {
                  await updateQuest.mutateAsync({
                    sessionId: sessionId,
                    id: messageData.id,
                    update: {
                      reply: '',
                      replies: [],
                    },
                  });

                  // Re-enable Research Mode so user can make a new selection
                  setLLM({
                    researchMode: {
                      ...researchMode,
                      enabled: true,
                    },
                  });

                  toast.success('Response deselected. Research Mode re-enabled.');

                  queryClient.invalidateQueries({ queryKey: ['quests', 'session', sessionId] });
                } catch (error) {
                  console.error('Failed to deselect response:', error);
                  toast.error('Failed to deselect response');
                }
              }
            }}
            onSelectResponse={async (configId, response, modelInfo) => {
              // Update the original message to show which response was selected
              if (messageData.id) {
                try {
                  // Update the main reply to be the selected response
                  await updateQuest.mutateAsync({
                    sessionId: sessionId,
                    id: messageData.id,
                    update: {
                      reply: response,
                      replies: [response],
                    },
                  });

                  const parameters = parametersForResult(researchMode?.configurations, {
                    configurationId: configId,
                    model: modelInfo.model,
                    parameters: messageData.researchModeResults?.find(result => result.configurationId === configId)
                      ?.parameters,
                  });

                  // Disable Research Mode and switch to selected model/parameters
                  setLLM({
                    researchMode: {
                      ...researchMode,
                      enabled: false,
                    },
                    ...(modelInfo.model ? { model: modelInfo.model } : {}),
                    ...(parameters && {
                      temperature: parameters.temperature,
                      max_tokens: parameters.maxTokens,
                      top_p: parameters.topP,
                      ...(parameters.frequencyPenalty !== undefined && {
                        frequency_penalty: parameters.frequencyPenalty,
                      }),
                    }),
                  });

                  toast.success(
                    `Selected ${modelInfo.label || modelInfo.model || 'the'} response. Research Mode disabled.`
                  );

                  queryClient.invalidateQueries({ queryKey: ['quests', 'session', sessionId] });
                } catch (error) {
                  console.error('Failed to update quest with selection:', error);
                  toast.error('Failed to select response');
                }
              }
            }}
            selectedConfigId={(() => {
              // Determine if a response was already selected by checking if the reply matches one of the results
              if (messageData.reply && messageData.researchModeResults) {
                const selectedResult = messageData.researchModeResults.find(
                  result => result.response === messageData.reply
                );
                return selectedResult?.configurationId;
              }
              return undefined;
            })()}
            onUseModel={config => {
              // Apply the Research Mode configuration to the main model settings
              setLLM({
                model: config.model,
                temperature: config.parameters.temperature,
                top_p: config.parameters.topP,
                max_tokens: config.parameters.maxTokens,
                presence_penalty: config.parameters.presencePenalty,
                frequency_penalty: config.parameters.frequencyPenalty,
              });

              // Optionally disable Research Mode after adopting settings
              const disableResearchMode = useLLM.getState().setResearchMode;
              disableResearchMode({ enabled: false });
            }}
            // Last, so it overrides the handlers above: without them the picker renders no buttons.
            {...(readOnly && { onSelectResponse: undefined, onDeselectResponse: undefined, onUseModel: undefined })}
          />
        ) : (
          <PromptReplies
            messageData={messageData}
            onSendMessage={onSendMessage}
            showSyntaxHighlight={showSyntaxHighlight}
            isExpandable={isExpandable}
            messageId={messageData.id}
            onEdit={
              readOnly
                ? undefined
                : (newReply: string) => {
                    if (!messageData.id || !sessionId) return;
                    const update = messageData.reply ? { reply: newReply } : { replies: [newReply] };
                    updateQuest.mutate({
                      sessionId,
                      id: messageData.id,
                      update,
                    });
                  }
            }
          />
        )}
        {/* "Show reasoning" disclosure — only present when this Quest was
            created from a persisted agent_execute run (see `persistRunAsQuest`
            in agentExecutor.ts). Lazy-loads the iteration trace from the
            AgentExecution doc and replays it inline under the reply. */}
        {messageData.agentExecutionId && sessionId ? (
          <ReasoningDisclosure agentExecutionId={messageData.agentExecutionId} sessionId={sessionId} />
        ) : null}
        {messageData.oob &&
          (() => {
            let artifact: {
              type: 'mermaid' | 'recharts' | 'image';
              data: string;
              title?: string;
              description?: string;
            } | null = null;
            try {
              const parsed = JSON.parse(messageData.oob);
              if (parsed.type === 'mermaid' || parsed.type === 'recharts' || parsed.type === 'image') {
                artifact = parsed;
              }
            } catch {
              // not artifact JSON - fall through to plain text
            }
            if (artifact) {
              return (
                <Suspense fallback={null}>
                  <TavernArtifactRenderer artifact={artifact} compact={false} />
                </Suspense>
              );
            }
            return (
              <Box
                className="oob-message"
                sx={{
                  display: 'flex',
                  alignSelf: 'flex-end',
                  marginRight: '1vw',
                  borderRadius: '10px',
                  backgroundColor: 'neutral.100',
                }}
              >
                <Typography variant="plain" level="body-xs" sx={{ color: 'primary.700', marginX: '5px' }}>
                  {messageData.oob}
                </Typography>
              </Box>
            );
          })()}
        {/* Proactive feedback ask, gated on the turn's own diagnosis (#1873). Restricted to one
            turn: that is the frequency cap that matters, since a notebook whose retrieval is broken
            produces a whole column of failing turns. Note `isLastMessage` is last of the RENDERED
            list, which buildChatHistory has already filtered by the pinned-only
            toggle - so under an active filter this can be an older turn rather than the newest one.
            Still exactly one banner either way, and still a genuinely failing turn, so the cap
            holds; it is only the "the turn you are still thinking about" part that weakens.
            Rendered here rather than inside either action row so the desktop/mobile branches below
            cannot drift into showing it twice or not at all. */}
        {!readOnly && !isProcessingPrompt && isLastMessage && (
          <AnswerFeedbackPrompt
            promptMeta={messageData.promptMeta}
            questId={isPersistedMessage ? messageData.id : undefined}
            // Fail-closed while the feedback read is still in flight: an already-reported turn
            // must never flash this banner on a fresh page load just because `isReported`
            // resolved from "unknown" to "false" before the real read landed.
            isReported={isReported || isFeedbackLoading}
            onReport={handleOpenBugReportModal}
          />
        )}
        {/* A directed notebook's own first prompt reads as a video request, so it is not offered there. */}
        {!readOnly &&
          !isProcessingPrompt &&
          isLastMessage &&
          isPersistedMessage &&
          !sourceSession?.productionCompositionId && (
            <ProductionSuggestionCard prompt={messageData.prompt} questId={messageData.id} />
          )}

        <Box
          className="message-footer"
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
            position: 'relative',
          }}
        >
          {/* Sits outside the action row, not in it: the row is hidden until the message is
              hovered, and a child cannot be more opaque than its parent. Out of flow, so it
              takes the row's resting place without displacing it. Desktop only - the mobile
              row is always visible, where the orange glyph is already the marker. */}
          {!isMobile && isReported && !isProcessingPrompt && !isLastMessage && (
            <Typography
              className="reported-badge"
              data-testid="message-reported-badge"
              level="body-xs"
              sx={theme => ({
                position: 'absolute',
                left: 0,
                top: '50%',
                transform: 'translateY(-50%)',
                pointerEvents: 'none',
                color: theme.vars.palette.warning.softColor,
              })}
            >
              Reported
            </Typography>
          )}
          {!isMobile ? (
            <Stack className="action-buttons-web" direction={'row'} gap="8px" alignItems="center">
              {!isProcessingPrompt && (
                <>
                  {/* Advanced actions in menu */}
                  <Dropdown>
                    <Tooltip title="More options">
                      <MenuButton
                        data-testid="message-actions-menu-btn"
                        slots={{ root: IconButton }}
                        slotProps={{ root: { variant: 'plain', color: 'neutral', size: 'sm' } }}
                        sx={chatActionButtonSx}
                      >
                        <MoreVertIcon />
                      </MenuButton>
                    </Tooltip>
                    <Menu
                      placement="bottom-start"
                      className="menuSurface advanced-menu-web"
                      sx={_theme => ({
                        minWidth: '180px',
                        '--ListItem-minHeight': '32px',
                        borderRadius: '6px',
                      })}
                    >
                      {moreOptionsItems}
                      {deleteMenuItem}
                    </Menu>
                  </Dropdown>

                  {/* Always visible primary action */}
                  <CopyTextButton text={extractedReplies ? extractedReplies[0] : ''} testId="message-copy-btn" />
                  <DownloadMenu
                    content={extractedReplies ? extractedReplies[0] : ''}
                    fileName={`${messageData.id}.md`}
                    variant="plain"
                    triggerSx={chatActionButtonSx}
                  />
                  {!readOnly && reportButton}
                  {correctAndRetryButton}
                  {!readOnly && !exportActionsDisabled && hasShareableReply && shareButton}

                  {/* Keep the modals */}
                  <BugReportModal
                    className="session-middle-bug-report-modal"
                    open={isBugReportModalOpen}
                    onClose={handleCloseBugReportModal}
                    promptMeta={messageData.promptMeta || null}
                    sessionId={sessionId}
                    questId={isPersistedMessage ? messageData.id : undefined}
                    turnState={unsavedTurnState}
                    onSubmitted={handleReportSubmitted}
                  />
                  <ContentPreviewModal
                    open={showBlogPreviewModal}
                    onClose={() => setShowBlogPreviewModal(false)}
                    initialTitle={blogPreviewTitle}
                    initialContent={blogPreviewContent}
                    initialSummary={blogPreviewSummary}
                    initialTags={blogPreviewTags}
                  />
                </>
              )}
            </Stack>
          ) : (
            <Stack className="action-buttons-mobile" direction={'row'} gap="4px" alignItems="center">
              {!isProcessingPrompt && (
                <>
                  <Tooltip title="More options">
                    <IconButton
                      data-testid="message-actions-menu-btn"
                      aria-label="More options"
                      aria-haspopup="dialog"
                      variant="plain"
                      color="neutral"
                      size="sm"
                      onClick={() => setActionsSheetOpen(true)}
                      sx={chatActionButtonSx}
                    >
                      <MoreVertIcon />
                    </IconButton>
                  </Tooltip>
                  {/* The one action kept in the row: the most common thing done with an answer. */}
                  <CopyTextButton text={extractedReplies ? extractedReplies[0] : ''} testId="message-copy-btn" />
                  {/* Reporting lives in the sheet; a reported answer keeps its orange mark here. */}
                  {!readOnly && isReported && reportButton}

                  <BottomSheet
                    open={actionsSheetOpen}
                    onClose={closeActionsSheet}
                    label="Answer actions"
                    keepHeight={actionsSheetView !== 'main'}
                    data-testid="message-actions-sheet"
                  >
                    {actionsSheetView === 'download' ? (
                      <>
                        <BottomSheetHeader
                          title="Download"
                          backTestId="message-actions-back-btn"
                          onBack={() => setActionsSheetView('main')}
                        />
                        <MenuList variant="plain" sx={ACTIONS_SHEET_LIST_SX} onClick={closeActionsSheetOnPick}>
                          <ReplyDownloadMenuItems
                            content={extractedReplies ? extractedReplies[0] : ''}
                            fileName={`${messageData.id}.md`}
                          />
                        </MenuList>
                      </>
                    ) : (
                      <MenuList variant="plain" sx={ACTIONS_SHEET_LIST_SX} onClick={closeActionsSheetOnPick}>
                        {canCorrect && (
                          <MenuItem data-testid="message-menu-correct-retry" onClick={() => setIsCorrecting(true)}>
                            <ListItemDecorator>
                              <EditNoteIcon />
                            </ListItemDecorator>
                            Correct and retry
                          </MenuItem>
                        )}
                        {!readOnly && !exportActionsDisabled && hasShareableReply && (
                          <MenuItem data-testid="message-menu-share" onClick={handleShareReply}>
                            <ListItemDecorator>
                              <ShareOutlinedIcon />
                            </ListItemDecorator>
                            Publish & Share
                          </MenuItem>
                        )}
                        <MenuItem
                          data-testid="message-menu-download"
                          data-keeps-sheet-open
                          onClick={() => setActionsSheetView('download')}
                        >
                          <ListItemDecorator>
                            <SaveAltIcon />
                          </ListItemDecorator>
                          Download
                          <ChevronRightIcon sx={{ ml: 'auto', color: 'text.tertiary' }} />
                        </MenuItem>
                        {moreOptionsItems}
                        {!readOnly && (
                          <MenuItem
                            data-testid="message-menu-report"
                            color={isReported ? 'warning' : 'neutral'}
                            onClick={handleOpenBugReportModal}
                          >
                            <ListItemDecorator sx={{ color: 'inherit' }}>
                              <BugReportOutlinedIcon />
                            </ListItemDecorator>
                            {isReported ? 'Reported' : 'Report an issue'}
                          </MenuItem>
                        )}
                        {deleteMenuItem}
                      </MenuList>
                    )}
                  </BottomSheet>

                  {/* Keep the modals */}
                  <BugReportModal
                    className="session-middle-bug-report-modal"
                    open={isBugReportModalOpen}
                    onClose={handleCloseBugReportModal}
                    promptMeta={messageData.promptMeta || null}
                    sessionId={sessionId}
                    questId={isPersistedMessage ? messageData.id : undefined}
                    turnState={unsavedTurnState}
                    onSubmitted={handleReportSubmitted}
                  />
                  <ContentPreviewModal
                    open={showBlogPreviewModal}
                    onClose={() => setShowBlogPreviewModal(false)}
                    initialTitle={blogPreviewTitle}
                    initialContent={blogPreviewContent}
                    initialSummary={blogPreviewSummary}
                    initialTags={blogPreviewTags}
                  />
                </>
              )}
            </Stack>
          )}

          <Box className="message-info" sx={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {!isProcessingPrompt && messageData.promptMeta?.functionCalls && (
              <ToolsUsed functionCalls={messageData.promptMeta.functionCalls} size="sm" />
            )}

            {adminSettings.enforceCredits &&
            currentUser?.showCreditsUsed !== false &&
            !isProcessingPrompt &&
            typeof messageData.creditsUsed === 'number' ? (
              <Tooltip
                title={
                  costParts.length > 0 ? (
                    <Box data-testid="credits-used-breakdown">
                      {costParts.map(part => (
                        <Box key={`${part.label}|${part.model ?? ''}`}>
                          {part.label}
                          {part.model ? ` (${getModelDisplayName(part.model)})` : ''}: {formatAnswerCost(part.credits)}
                        </Box>
                      ))}
                      <Box sx={{ mt: 0.5 }}>You can hide this in your profile.</Box>
                    </Box>
                  ) : (
                    'Credits this answer used. You can hide this in your profile.'
                  )
                }
              >
                <Chip
                  data-testid="credits-used"
                  size="sm"
                  variant="soft"
                  sx={messageMetaChipSx}
                  startDecorator={<CreditIcon sx={{ fontSize: 12 }} />}
                >
                  {/* The balance line above the composer already says these are credits, so the
                      row shows the bare number; screen readers still get the unit. */}
                  {formatAnswerCostAmount(messageData.creditsUsed)}
                  <Box component="span" sx={visuallyHidden}>
                    {` ${answerCostUnit(messageData.creditsUsed)}`}
                  </Box>
                  {costParts.length > 0 && ` (${formatCostParts(costParts)})`}
                </Chip>
              </Tooltip>
            ) : null}

            {!isProcessingPrompt &&
              answeringModel &&
              !(messageData.researchModeResults && messageData.researchModeResults.length > 0) && (
                <ModelChip displayName={answeringModel.label} replaces={answeringModel.replaces} />
              )}

            {messageData.correctsQuestId && (
              <Tooltip title="You sent this as a correction of an earlier answer">
                <Chip
                  data-testid="message-correction-chip"
                  size="sm"
                  variant="soft"
                  sx={messageMetaChipSx}
                  startDecorator={<EditNoteIcon sx={{ fontSize: 14 }} />}
                >
                  Correction
                </Chip>
              </Tooltip>
            )}
          </Box>

          {isCorrecting && canCorrect && (
            <CorrectionComposer
              onCancel={handleCancelCorrection}
              onSubmit={handleSubmitCorrection}
              isSubmitting={isSubmittingCorrection}
            />
          )}
        </Box>
      </Stack>
    );
  }
);

MessageContent.displayName = 'MessageContent';

export default MessageContent;
