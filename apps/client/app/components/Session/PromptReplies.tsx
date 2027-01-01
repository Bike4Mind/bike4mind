import { ReplyMarkdownImage } from './ReplyMarkdownImage';
import ImageContainer from '@client/app/components/Session/ImageContainer';
import VideoContainer from '@client/app/components/Session/VideoContainer';
import { GeneratedAudioPlayer } from '@client/app/components/Session/GeneratedAudioPlayer';
import { GeneratedJobs } from '@client/app/components/Session/GeneratedJobs';
import { Box, Stack, Chip, Avatar, Tooltip, Button, Alert } from '@mui/joy';
import Typography from '@mui/joy/Typography';
import React, {
  FC,
  useCallback,
  useState,
  useRef,
  useEffect,
  useMemo,
  useContext,
  createContext,
  ComponentProps,
} from 'react';
import { ExtraProps, Options as ReactMarkdownOptions } from 'react-markdown';
import { createMarkdownComponents } from './markdown/markdownComponents';
import { StreamingMarkdown } from './markdown/StreamingMarkdown';
import {
  CITATION_MARKER_TAG,
  CitationMarker,
  shouldLinkCitationMarkers,
  ReplyCitablesContext,
  remarkCitationMarkers,
} from './markdown/inlineCitations';
import './markdown/observatory.css';
import { useMessageEditMode } from '@client/app/hooks/useMessageEditMode';
import ErrorBoundary from '@client/app/components/common/ErrorBoundary';
import LegacyQuestMasterNote from '@client/app/components/GenAI/LegacyQuestMasterNote';
import { isLegacyQuestMasterMessage } from '@client/app/components/GenAI/legacyQuestMasterPlan';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useFeatureEnabled } from '@client/app/hooks/useFeatureEnabled';
import { useContentTruncation } from '@client/app/hooks/useContentTruncation';
import QuoteActions from './QuoteActions';
import { link } from './MarkdownLink';
import { PromptReplyProps, ReplyContainerProps } from './types/UserPromptTypes';
import CodeBlockHeader from './CodeBlockHeader';
import HighlightedCode from '@client/app/components/common/HighlightedCode';
import ThoughtBubbles from './ThoughtBubbles';
import CodeArtifactPreviewCard from '../GenAI/CodeArtifactPreviewCard';
import ContentTransformPreviewCard from '../GenAI/ContentTransformPreviewCard';
import MermaidIcon from '@mui/icons-material/AccountTree';
import InsertDriveFileOutlined from '@mui/icons-material/InsertDriveFileOutlined';
import ImageDisplay from './ImageDisplay';
import { InsufficientCreditsNotice } from './InsufficientCreditsNotice';
import { AdminAiBudgetNotice } from './AdminAiBudgetNotice';
import MementoIndicator from './MementoIndicator';
import { agentAvatarFallbackSx } from '@client/app/components/Agent/AgentAvatar';
import { assistantReplyRemarkPlugins, promoteInlineLatexDollars } from '@client/app/utils/remarkPlugins';
import rehypeKatex from 'rehype-katex';
import { questGenerationJobs, type ChessArtifact, type MermaidArtifact } from '@bike4mind/common';
import { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import { useArtifactViewerAvailable } from './ArtifactViewerContext';
import EditModeContent from './EditModeContent';
import { ExpandCollapseButton } from './ExpandCollapseButton';
import {
  IAgent,
  GENERATED_AUDIO_EXTENSION_RE,
  GENERATED_IMAGE_EXTENSION_RE,
  MCP_ACTION_REPLACED_ERROR_CODE,
} from '@bike4mind/common';
import { ArtifactElisionBanner } from './ArtifactElisionBanner';
import { RetrievalCoverageBanner } from './RetrievalCoverageBanner';
import { RetrievalFloorBanner } from './RetrievalFloorBanner';
import { LowOutputBudgetBanner, useLowOutputBudget } from './LowOutputBudgetBanner';
import { useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { isAxiosError } from 'axios';
import { z } from 'zod';
import { useGeneratedMediaUrls } from '@client/app/hooks/data/generatedMedia';
import { useGetSessionAgents } from '@client/app/hooks/data/agents';
import {
  parseArtifactsWithFallback,
  shouldWarnElidedArtifact,
  validateMermaidSyntax,
} from '@bike4mind/server-utils/app/utils/artifactParser';
import { groupReactArtifacts } from '@client/app/utils/reactArtifactGroup';
import RechartsRenderer from '../Charts/RechartsRenderer';
import ChessBoard from '../Chess/ChessBoard';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { extractReplies, extractThinking } from '@bike4mind/server-utils/shared/replyUtils';
import DeepResearchProgress from '../GenAI/DeepResearchProgress';
import PromptEnhancementBanner from './PromptEnhancementBanner';
import { extractCodeBlockTitle } from '@client/app/utils/codeBlockTitleExtractor';
import CitableSources from './CitableSources';
import {
  parseChartJSON,
  ChartParseError,
  getChartErrorMessage,
} from '@bike4mind/server-utils/app/utils/chartJsonParser';
import NavigationButtons from './NavigationButtons';
import ReplyChoiceButtons from './ReplyChoiceButtons';
import ReplyAccessories from './ReplyAccessories';
import EnableWebSearchAction from './EnableWebSearchAction';
import AttachmentNotices from './AttachmentNotices';
import { TurnTimingNotice } from './TurnTimingNotice';
import { NotebookExecutionButtons } from './NotebookExecutionButtons';
import type { IChatHistoryItem, UiSideEffect } from '@bike4mind/common';
import {
  claimLiveDispatch,
  claimReplayDispatch,
  dispatchUiSideEffects,
  noteReplyInFlight,
  settleReplyInFlight,
} from '@client/app/utils/uiSideEffectDispatcher';
import { wasStoppedBeforeReply } from '@client/app/utils/silentThinking';
import { getReplyTruncationState, repairTruncatedArtifact } from '@client/app/utils/replyTruncation';
import { GitHubProjectActionTarget } from './GitHubProjectActionTarget';

import SearchResultCards from './SearchResultCards';
import { SEARCH_RESULT_CARDS_LANGUAGE } from './parseSearchResultCards';
import LocationMap from './LocationMap';
import { LOCATION_MAP_LANGUAGE, placesFromCitables } from './parseLocationMap';
import type { CitableSource, WebSearchPlace } from '@bike4mind/common';

// Artifact system (extracted modules)
import ArtifactRenderer from './artifacts/ArtifactRenderer';
import {
  isBlogPendingAction,
  isConfirmableMcpTool,
  isCustomConnectorAction,
} from '@client/app/utils/confirmableMcpTool';
import {
  extractChessJson,
  validateChessFen,
  trackChessState,
  pushChessToSidePanel,
  openChessInSidePanel,
  latestChessStateMap,
  InlineChessBoard,
  type ChessFenResult,
  type LatestChessState,
} from './artifacts/handlers/chess';

// Code block registry: stable IDs for code blocks during streaming

const codeBlockRegistry = new Map<string, Set<string>>();

function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36).slice(0, 8);
}

// Whether the reply this code block belongs to has finished streaming. Read via context
// (ReplyCompleteContext.Provider, below) rather than a `createCodeComponent` argument: its
// caller memoizes the return value on `syntaxTheme` alone, so the `code` component's own
// identity stays stable across the streaming -> completed transition. If `completed` instead
// flowed in as a closed-over value, changing it would change `codeComponent`'s identity the
// instant a reply finishes, and react-markdown treats a new `code` component as a new element
// type - every code block in the reply (image cards, charts, artifact previews) would unmount
// and remount at once.
export const ReplyCompleteContext = createContext(false);

// `code` (below) is a lowercase-named plain render helper, not a component ESLint's hooks rules
// recognize - and its body has pre-existing patterns (JSX inside try/catch, etc.) that would newly
// fail component-purity lint rules if it were renamed to look like one. This wrapper is the actual
// component that reads the context, kept tiny and hook-clean on purpose.
const SearchResultCardsInReply: FC<{ content: string }> = ({ content }) => {
  const replyComplete = useContext(ReplyCompleteContext);
  return <SearchResultCards content={content} replyComplete={replyComplete} />;
};

const NO_CITABLES: readonly CitableSource[] = [];

// The web_search places of the reply being rendered, keyed by place id - the only source of map
// pins. Context for the same identity-stability reason as ReplyCompleteContext above.
export const ReplyPlacesContext = createContext<ReadonlyMap<string, WebSearchPlace>>(new Map());

const LocationMapInReply: FC<{ content: string }> = ({ content }) => {
  const replyComplete = useContext(ReplyCompleteContext);
  const placesById = useContext(ReplyPlacesContext);
  return <LocationMap content={content} placesById={placesById} replyComplete={replyComplete} />;
};

// Markdown `code` component: handles inline artifacts in code blocks. HighlightedCode resolves
// the syntax theme from a hook of its own, so the only input is viewerAvailable: whether the host
// renders the side-panel viewer (ArtifactViewerContext). Without one, the chess and Mermaid blocks
// show their content without offering to open it there.
export const createCodeComponent = ({ viewerAvailable = true }: { viewerAvailable?: boolean } = {}) => {
  const code = ({ node, className, children, ref, ...props }: ComponentProps<'code'> & ExtraProps) => {
    const match = /language-(\w+)/.exec(className || '');
    const language = match ? match[1] : 'text';
    // An empty fence has no children at all.
    const codeContent = String(children ?? '').replace(/\n$/, '');
    const lineCount = codeContent.split('\n').length;
    const inline =
      node?.position?.start.line === node?.position?.end.line &&
      node?.position?.start.column !== node?.position?.end.column;

    // Generate a stable yet unique ID for this code block
    const position = node?.position?.start.line || '';
    const firstChars = codeContent.slice(0, 100).replace(/\s/g, '');
    const baseId = `code-${language}-${position}-${firstChars}`;
    const contentHash = simpleHash(codeContent);

    let artifactId: string;
    if (!codeBlockRegistry.has(baseId)) {
      codeBlockRegistry.set(baseId, new Set([contentHash]));
      artifactId = baseId;
    } else {
      const hashSet = codeBlockRegistry.get(baseId)!;
      if (!hashSet.has(contentHash)) {
        hashSet.add(contentHash);
      }
      artifactId = `${baseId}-${contentHash}`;
    }

    // Legacy blog-draft JSON detection - fallback for drafts persisted before the
    // <artifact> path; the artifact handler is now the primary route. Kept for
    // backward compatibility; silently no-ops on non-matching JSON.
    if (language === 'json') {
      try {
        const parsed = JSON.parse(codeContent);
        if (
          parsed.title &&
          parsed.content &&
          typeof parsed.title === 'string' &&
          typeof parsed.content === 'string' &&
          parsed.suggestedTags &&
          Array.isArray(parsed.suggestedTags)
        ) {
          return (
            <Box sx={{ my: 2 }}>
              <ContentTransformPreviewCard
                data={{
                  title: parsed.title,
                  content: parsed.content,
                  summary: parsed.summary || '',
                  suggestedTags: parsed.suggestedTags,
                }}
              />
            </Box>
          );
        }
      } catch {
        // Not a blog-draft JSON block - fall through to normal code rendering.
      }
    }

    // Model-authored image cards for a visual web_search answer, placed inline by the model.
    if (language === SEARCH_RESULT_CARDS_LANGUAGE) {
      return <SearchResultCardsInReply content={codeContent} />;
    }

    // Model-placed inline map of a location web_search's places.
    if (language === LOCATION_MAP_LANGUAGE) {
      return <LocationMapInReply content={codeContent} />;
    }

    // Recharts inline rendering
    if (language === 'recharts') {
      try {
        const rechartsConfig = parseChartJSON(codeContent);
        return (
          <RechartsRenderer
            config={rechartsConfig}
            title={rechartsConfig.title}
            description={rechartsConfig.description}
            forceMode="inline"
          />
        );
      } catch (error) {
        const errorMessage =
          error instanceof ChartParseError ? getChartErrorMessage(error) : 'Invalid chart configuration';
        return (
          <Box sx={{ my: 2, p: 2, border: '1px solid', borderColor: 'danger.300', borderRadius: 'sm' }}>
            <Typography level="body-sm" color="danger">
              Error rendering chart: {errorMessage}
            </Typography>
            <Box
              component="pre"
              sx={{
                mt: 1,
                p: 1,
                bgcolor: 'background.level1',
                borderRadius: 'sm',
                fontSize: '0.875rem',
                fontFamily: 'monospace',
                overflow: 'auto',
                maxHeight: '200px',
              }}
            >
              {codeContent}
            </Box>
          </Box>
        );
      }
    }

    // Chess inline rendering
    if (language === 'chess') {
      try {
        const jsonStr = extractChessJson(codeContent);
        if (!jsonStr) throw new Error('No JSON in chess data');
        const chessData = JSON.parse(jsonStr);
        const fen = chessData.fen || chessData.resultingFen;
        if (!fen) throw new Error('No FEN in chess data');

        const turnLabel = chessData.turn === 'w' ? 'White' : 'Black';
        let statusText = `${turnLabel} to move`;
        if (chessData.isCheckmate) statusText = `Checkmate! ${chessData.turn === 'w' ? 'Black' : 'White'} wins`;
        else if (chessData.isStalemate) statusText = 'Stalemate \u2014 draw';
        else if (chessData.isDraw) statusText = 'Draw';
        else if (chessData.isCheck) statusText = `${turnLabel} to move \u2014 Check!`;

        const openChessInSidePanelFromCode = () => {
          const urlSessionId =
            typeof window !== 'undefined' ? window.location.pathname.match(/\/notebooks\/([^/]+)/)?.[1] : undefined;
          let latest: LatestChessState | undefined;
          if (urlSessionId) {
            latest = latestChessStateMap.get(urlSessionId);
          }
          if (!latest) {
            for (const entry of latestChessStateMap.values()) {
              if (!latest || (entry.moveNumber ?? 0) >= (latest.moveNumber ?? 0)) {
                latest = entry;
              }
            }
          }
          const useFen = latest?.fen || fen;
          const useJsonStr = latest?.jsonStr || jsonStr;
          const useData = latest || chessData;
          const now = new Date();
          const chessArtifact: ChessArtifact = {
            id: `chess-${useFen.replace(/\s+/g, '-').slice(0, 20)}-${Date.now()}`,
            type: 'chess',
            title: 'Chess Game',
            content: useJsonStr,
            createdAt: now,
            updatedAt: now,
            metadata: {
              fen: useFen,
              turn: useData.turn as 'w' | 'b' | undefined,
              lastMove: useData.move ? { from: useData.move.from, to: useData.move.to } : undefined,
              isCheck: useData.isCheck,
              isCheckmate: useData.isCheckmate,
              isDraw: useData.isDraw,
              isGameOver: useData.isGameOver,
              moveNumber: useData.moveNumber,
            },
          };
          setSessionLayout({
            layout: 'vertical',
            artifactData: {
              type: 'chess',
              content: chessArtifact,
              mimeType: 'application/vnd.ant.chess',
              id: chessArtifact.id,
            },
          });
        };

        return (
          <Box
            onClick={viewerAvailable ? openChessInSidePanelFromCode : undefined}
            data-testid="code-chess-board"
            sx={{
              my: 2,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 1,
              ...(viewerAvailable && { cursor: 'pointer', '&:hover': { opacity: 0.85 } }),
            }}
          >
            <ChessBoard
              fen={fen}
              lastMove={chessData.move ? { from: chessData.move.from, to: chessData.move.to } : undefined}
            />
            <Typography level="body-sm" sx={{ fontWeight: 500 }}>
              {statusText}
              {chessData.moveNumber ? ` \u2014 Move ${chessData.moveNumber}` : ''}
            </Typography>
            {viewerAvailable && (
              <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                Click to open interactive board
              </Typography>
            )}
          </Box>
        );
      } catch (err) {
        console.warn('[Chess] Failed to parse chess data:', err, 'Content:', codeContent.slice(0, 200));
        return (
          <Box sx={{ my: 2, p: 2, border: '1px solid', borderColor: 'danger.300', borderRadius: 'sm' }}>
            <Typography level="body-sm" color="danger">
              Error rendering chess board: {err instanceof Error ? err.message : 'Invalid data'}
            </Typography>
            <Box
              component="pre"
              sx={{
                mt: 1,
                p: 1,
                bgcolor: 'background.level1',
                borderRadius: 'sm',
                fontSize: '0.875rem',
                fontFamily: 'monospace',
                overflow: 'auto',
                maxHeight: '200px',
              }}
            >
              {codeContent}
            </Box>
          </Box>
        );
      }
    }

    // Mermaid preview
    if (language === 'mermaid') {
      const validation = validateMermaidSyntax(codeContent);
      const displayContent = validation.cleanedContent || codeContent;

      return (
        <Box
          data-testid="code-mermaid-block"
          sx={{
            my: 2,
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: 'sm',
            p: 2,
            ...(viewerAvailable && { cursor: 'pointer', '&:hover': { bgcolor: 'background.level1' } }),
          }}
          onClick={() => {
            if (!viewerAvailable) return;
            const mermaidArtifact: MermaidArtifact = {
              id: `mermaid-${Math.random().toString(36).substring(2, 11)}`,
              type: 'mermaid',
              title: 'Mermaid Diagram',
              content: displayContent,
              metadata: {
                chartType: 'flowchart',
                description: 'Generated Mermaid diagram',
              },
              createdAt: new Date(),
              updatedAt: new Date(),
            };

            setSessionLayout({
              layout: 'vertical',
              artifactData: {
                type: 'mermaid',
                content: mermaidArtifact,
                mimeType: 'text/plain',
                id: mermaidArtifact.id,
              },
            });
          }}
        >
          <Stack direction="row" spacing={1} alignItems="center" mb={1}>
            <MermaidIcon sx={{ color: 'neutral.300', fontSize: '1.25rem' }} />
            <Typography level="body-sm">
              {viewerAvailable ? 'Click to view Mermaid diagram' : 'Mermaid diagram'}
            </Typography>
          </Stack>
          <Box
            component="pre"
            sx={{
              p: 2,
              borderRadius: 'sm',
              bgcolor: 'background.level1',
              overflow: 'auto',
              fontSize: '0.875rem',
              fontFamily: 'monospace',
              whiteSpace: 'pre-wrap',
              // With no viewer to open, this source is all the reader gets, so it is not clipped.
              maxHeight: viewerAvailable ? '100px' : undefined,
            }}
          >
            {displayContent}
          </Box>
        </Box>
      );
    }

    // Inline code or short snippet
    if (inline || lineCount <= 10) {
      return !inline ? (
        <CodeBlockHeader code={codeContent} language={language}>
          <HighlightedCode code={codeContent} language={language} />
        </CodeBlockHeader>
      ) : (
        // Bare <code>: observatory.css owns the inline-code skin, and a hardcoded
        // sx here would only lose to it on specificity while reading as live.
        <code {...props}>{children}</code>
      );
    }

    // Longer code blocks -> CodeArtifact preview card
    const extractedTitle = extractCodeBlockTitle(codeContent, language);

    const codeArtifact = {
      title: extractedTitle,
      description: codeContent.split('\n').slice(0, 2).join('\n') + '...',
      language,
      code: codeContent,
      lineCount,
    };

    return (
      <Box sx={{ my: 2 }}>
        <CodeArtifactPreviewCard data={codeArtifact} artifactId={artifactId} />
      </Box>
    );
  };

  return code;
};

// Other markdown components

function omitBetweenTags(input: string, openTag: string, closeTag: string): string {
  let result = input;
  let openIndex = result.indexOf(openTag);

  while (openIndex !== -1) {
    const closeIndex = result.indexOf(closeTag, openIndex + openTag.length);

    if (closeIndex === -1) {
      result = result.substring(0, openIndex);
      break;
    } else {
      result = result.substring(0, openIndex) + result.substring(closeIndex + closeTag.length);
    }

    openIndex = result.indexOf(openTag);
  }

  return result;
}

/**
 * Partition the files a tool dropped into `quest.images` this turn into three disjoint
 * buckets by extension: the inline <img> grid, inline <audio> players, and download
 * chips (everything else - also surfaced in the Knowledge Base). Every entry lands in
 * exactly one bucket, and `others` is the catch-all so a newly added media type degrades
 * to a download chip rather than silently vanishing or rendering as a broken <img>.
 */
export function classifyGeneratedFiles(files: string[]): {
  images: string[];
  audio: string[];
  others: string[];
} {
  const images: string[] = [];
  const audio: string[] = [];
  const others: string[] = [];
  for (const file of files) {
    if (GENERATED_IMAGE_EXTENSION_RE.test(file)) images.push(file);
    else if (GENERATED_AUDIO_EXTENSION_RE.test(file)) audio.push(file);
    else others.push(file);
  }
  return { images, audio, others };
}

// PromptReplies: top-level component (public API unchanged)

const PromptReplies: FC<PromptReplyProps> = ({
  messageData,
  onSendMessage,
  showSyntaxHighlight,
  isExpandable,
  onEdit,
  comparisonCard,
  footnoteScope,
}) => {
  const replies = useMemo(() => extractReplies(messageData), [messageData]);

  // extractThinking walks every thinking block across every reply slot (see
  // appendStreamedChunk: a tool-using turn reopens thinking inside the slot that already
  // holds the partial answer), so ThoughtBubbles gets parsed reasoning text rather than a
  // whole slot with the answer and raw <think> markers still in it.
  const thought = useMemo(() => extractThinking(messageData), [messageData]);

  // quest.images carries every file a tool generated this turn, but not all of them are
  // images - e.g. excel_generation drops an .xlsx and audio_generation (or a pre-job music turn) an audio track in
  // here. Classify once into the inline grid, inline audio players, and download chips
  // (non-image/-audio files, also surfaced in the Knowledge Base) so each lands in exactly
  // one place instead of rendering as a broken <img>. See classifyGeneratedFiles.
  const generatedBuckets = useMemo(() => classifyGeneratedFiles(messageData.images ?? []), [messageData.images]);
  const videoKeys = useMemo(() => (messageData.videos ?? []).filter(Boolean), [messageData.videos]);
  const allGeneratedKeys = useMemo(
    () => [...generatedBuckets.images, ...generatedBuckets.audio, ...generatedBuckets.others, ...videoKeys],
    [generatedBuckets, videoKeys]
  );
  const { urls: generatedMediaUrls } = useGeneratedMediaUrls(messageData.sessionId, allGeneratedKeys);

  // Entries whose presigned URL has not resolved yet (or that the caller may not read) are omitted
  // rather than rendered with an empty src.
  const { images, audio, generatedFiles, videos } = useMemo(() => {
    const resolve = (keys: string[]) =>
      keys.flatMap(key => {
        const url = generatedMediaUrls[key];
        return url ? [{ key, url }] : [];
      });
    return {
      images: resolve(generatedBuckets.images).map(entry => entry.url),
      audio: resolve(generatedBuckets.audio).map(entry => entry.url),
      generatedFiles: resolve(generatedBuckets.others).map(({ key, url }) => ({ name: key, url })),
      videos: resolve(videoKeys).map(entry => entry.url),
    };
  }, [generatedBuckets, videoKeys, generatedMediaUrls]);

  // Extract notebook content from tool results
  const notebookContent = useMemo(() => {
    const { toolResults } = messageData;
    if (toolResults) {
      for (const result of toolResults) {
        try {
          const parsed = JSON.parse(result.content);
          if (
            typeof parsed.nbformat === 'number' &&
            parsed.nbformat >= 1 &&
            parsed.nbformat_minor !== undefined &&
            Array.isArray(parsed.cells) &&
            parsed.cells.length > 0 &&
            parsed.cells.every(
              (cell: { cell_type?: string }) =>
                cell.cell_type === 'code' || cell.cell_type === 'markdown' || cell.cell_type === 'raw'
            )
          ) {
            return result.content;
          }
        } catch {
          // Not valid JSON, skip
        }
      }
    }
    return undefined;
  }, [messageData]);

  return (
    <>
      <ReplyContainer
        completed={messageData.status === 'done'}
        settled={messageData.status === 'done' || messageData.status === 'stopped'}
        streaming={messageData.status === 'running'}
        stoppedBeforeReply={wasStoppedBeforeReply(messageData)}
        errorCode={messageData.errorCode}
        showSyntaxHighlight={showSyntaxHighlight}
        reply={replies[0]}
        thought={thought}
        images={images}
        generatedFiles={generatedFiles}
        videos={videos}
        generationJobs={questGenerationJobs(messageData)}
        audio={audio}
        isExpandable={isExpandable}
        promptMeta={messageData.promptMeta}
        onSendMessage={onSendMessage}
        messageId={messageData.id}
        onEdit={onEdit}
        legacyQuestMasterPlan={isLegacyQuestMasterMessage(messageData)}
        agentIds={messageData.agentIds}
        originalPrompt={messageData.promptEnhancement?.originalPrompt}
        enhancedPrompt={messageData.promptEnhancement?.enhancedPrompt}
        promptWasEnhanced={messageData.promptEnhancement?.promptWasEnhanced}
        promptIntent={messageData.promptEnhancement?.intent}
        deepResearchState={messageData.deepResearchState}
        pendingAction={messageData.pendingAction}
        attachmentList={messageData.attachmentList}
        navigationIntents={messageData.navigationIntents}
        suggestedChoices={messageData.suggestedChoices}
        attachmentNotices={messageData.attachmentNotices}
        attachmentDelivery={messageData.attachmentDelivery}
        turnTiming={messageData.turnTiming}
        uiSideEffects={messageData.uiSideEffects}
        replySessionId={messageData.sessionId}
        jupyterNotebook={messageData.jupyterNotebook}
        notebookContent={notebookContent}
        comparisonCard={comparisonCard}
        footnoteScope={footnoteScope}
      />
    </>
  );
};

export default PromptReplies;

// AgentAttribution

export const AgentAttribution: FC<{ agentIds: string[]; sessionId?: string }> = ({ agentIds, sessionId }) => {
  // Attached agents include ones the session owner can read but this viewer cannot load by id.
  const { data: sessionAgents, isLoading: isLoadingSessionAgents } = useGetSessionAgents(sessionId ?? null);
  const { data } = useQuery({
    queryKey: ['agents', agentIds],
    queryFn: async () => {
      const deniedIds: string[] = [];
      if (!agentIds || agentIds.length === 0) return { agents: [], deniedIds };

      const agentPromises = agentIds.map(async agentId => {
        try {
          const response = await api.get<IAgent>(`/api/agents/${agentId}`);
          return response.data;
        } catch (error) {
          console.warn(`Failed to fetch agent ${agentId}:`, error);
          // Any other failure says nothing about access.
          if (isAxiosError(error) && [403, 404].includes(error.response?.status ?? 0)) deniedIds.push(agentId);
          return null;
        }
      });

      const results = await Promise.all(agentPromises);
      return { agents: results.filter((agent): agent is IAgent => agent !== null), deniedIds };
    },
    enabled: agentIds && agentIds.length > 0,
    staleTime: 5 * 60 * 1000,
  });

  const loaded = data?.agents ?? [];
  const held = data
    ? (sessionAgents ?? []).filter(a => agentIds.includes(a.id) && !loaded.some(l => l.id === a.id))
    : [];
  const agents = [...loaded, ...held];
  const cannotView = !isLoadingSessionAgents && !!data?.deniedIds.some(id => !agents.some(agent => agent.id === id));
  if (agents.length === 0 && !cannotView) {
    return null;
  }

  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        mb: 1,
        p: 1,
        borderRadius: 'sm',
        bgcolor: 'background.level1',
        border: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Typography level="body-xs" sx={{ color: 'text.tertiary', fontWeight: 'medium' }}>
        {agents.length + (cannotView ? 1 : 0) === 1 ? 'Agent Response:' : 'Collaborative Response:'}
      </Typography>

      <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap', minWidth: 0 }}>
        {cannotView && (
          <Chip variant="soft" color="neutral" size="sm" data-testid="reply-agent-no-access-chip">
            An agent you can&apos;t view
          </Chip>
        )}
        {agents.map(agent => (
          <Tooltip key={agent.id} title={agent.description || agent.name} placement="top">
            <Chip
              variant="soft"
              color="primary"
              size="sm"
              startDecorator={
                <Avatar
                  size="sm"
                  src={agent.visual?.portraitUrl || ''}
                  sx={{
                    width: 16,
                    height: 16,
                    fontSize: '10px',
                    fontWeight: 600,
                    ...agentAvatarFallbackSx(agent.name),
                  }}
                >
                  {agent.name.charAt(0).toUpperCase()}
                </Avatar>
              }
              sx={{
                maxWidth: '120px',
                '& .MuiChip-label': {
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontSize: '11px',
                },
              }}
            >
              {agent.name}
            </Chip>
          </Tooltip>
        ))}
      </Stack>

      {agents.length > 1 && (
        <Typography level="body-xs" sx={{ color: 'text.tertiary', ml: 'auto' }}>
          {agents.length} agents
        </Typography>
      )}
    </Box>
  );
};

// PendingActionButtons

interface PendingActionButtonsProps {
  pendingAction: NonNullable<ReplyContainerProps['pendingAction']>;
  messageId?: string;
  sessionId?: string;
}

const pendingActionErrorSchema = z.object({
  error: z.string().optional(),
  errorCode: z.string().optional(),
});

function getPendingActionError(error: unknown, fallbackMessage: string): { message: string; isReplaced: boolean } {
  if (isAxiosError(error)) {
    const parsedResponse = pendingActionErrorSchema.safeParse(error.response?.data);
    const responseData = parsedResponse.success ? parsedResponse.data : undefined;
    return {
      message: responseData?.error || error.message,
      isReplaced: error.response?.status === 409 && responseData?.errorCode === MCP_ACTION_REPLACED_ERROR_CODE,
    };
  }

  return {
    message: error instanceof Error ? error.message : fallbackMessage,
    isReplaced: false,
  };
}

// The confirm route executes only allowlisted write tools, so any other pending action gets no card.
const formatConfirmedOutput = (output: string) => {
  try {
    return JSON.stringify(JSON.parse(output), null, 2);
  } catch {
    return output;
  }
};

const BLOG_PREVIEW_MAX = 500;

/** Card text for a blog_publish / blog_edit action (params written by those tools, see blogPendingAction.ts). */
function blogCardText({ tool, params }: PendingActionButtonsProps['pendingAction']) {
  const str = (value: unknown) => (typeof value === 'string' ? value : '');
  const publishing = tool === 'blog_publish' || params.status === 'published';
  const preview = str(params.preview) || str(params.content);
  return {
    heading: publishing ? 'Publish this post?' : 'Update this blog post?',
    note: tool === 'blog_edit' ? 'If the post is published, the change shows right away.' : '',
    title: str(params.title),
    preview:
      preview.length > BLOG_PREVIEW_MAX
        ? `${preview.slice(0, BLOG_PREVIEW_MAX)}... (only the first ${BLOG_PREVIEW_MAX} characters are shown)`
        : preview,
    tags: Array.isArray(params.tags) ? params.tags.filter(tag => typeof tag === 'string').join(', ') : '',
    // Every changed field is listed; long text shows only its start (see the preview cut note).
    details: [
      str(params.postId) && `Post ID: ${str(params.postId)}`,
      str(params.summary) && `Summary: ${str(params.summary)}`,
      typeof params.publishedAt === 'number' &&
        `Publish date: ${new Date(params.publishedAt).toISOString().slice(0, 10)}`,
      tool === 'blog_edit' && params.status === 'draft' && 'Status: draft (hidden from readers)',
    ].filter((line): line is string => !!line),
    confirmLabel: publishing ? 'Publish' : 'Update',
  };
}

export const PendingActionButtons: FC<PendingActionButtonsProps> = props =>
  isConfirmableMcpTool(props.pendingAction.tool) ||
  isCustomConnectorAction(props.pendingAction) ||
  isBlogPendingAction(props.pendingAction.tool) ? (
    <PendingActionButtonsContent key={props.pendingAction.ts} {...props} />
  ) : null;

const PendingActionButtonsContent: FC<PendingActionButtonsProps> = ({ pendingAction, messageId, sessionId }) => {
  const storageKey = messageId ? `mcp-confirm-${messageId}-${pendingAction.ts}` : null;
  const storedData = storageKey && typeof window !== 'undefined' ? sessionStorage.getItem(storageKey) : null;
  const parsedData = storedData ? JSON.parse(storedData) : null;

  const [isLoading, setIsLoading] = useState(false);
  const [isConfirmed, setIsConfirmed] = useState(() => parsedData?.status === 'confirmed');
  const [isCancelled, setIsCancelled] = useState(() => parsedData?.status === 'cancelled');
  const [isReplaced, setIsReplaced] = useState(false);
  const [result, setResult] = useState<{ success: boolean; message: string; url?: string; output?: string } | null>(
    () => parsedData?.result || null
  );

  if (!messageId || !sessionId) {
    return null;
  }

  // eslint-disable-next-line react-hooks/purity -- pre-existing: time-based expiry check; render-time Date.now is acceptable here since the parent re-renders on quest updates
  const isExpired = pendingAction.ts && Date.now() - pendingAction.ts > 15 * 60 * 1000;

  const handleConfirm = async () => {
    if (!messageId || !sessionId) return;
    setIsLoading(true);
    try {
      const response = await api.post('/api/mcp/confirm', {
        questId: messageId,
        sessionId,
        confirmed: true,
        pendingActionTs: pendingAction.ts,
      });
      setIsConfirmed(true);
      setResult(response.data);
      if (storageKey) {
        const dataToStore = { status: 'confirmed', result: response.data };
        sessionStorage.setItem(storageKey, JSON.stringify(dataToStore));
      }
    } catch (error: unknown) {
      const { message, isReplaced } = getPendingActionError(error, 'Failed to execute action');
      if (isReplaced) {
        setIsReplaced(true);
      }
      setResult({
        success: false,
        message,
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleCancel = async () => {
    if (!messageId || !sessionId) return;
    setIsLoading(true);
    try {
      await api.post('/api/mcp/confirm', {
        questId: messageId,
        sessionId,
        confirmed: false,
        pendingActionTs: pendingAction.ts,
      });
      setIsCancelled(true);
      const cancelResult = { success: true, message: 'Action cancelled' };
      setResult(cancelResult);
      if (storageKey) {
        const dataToStore = { status: 'cancelled', result: cancelResult };
        sessionStorage.setItem(storageKey, JSON.stringify(dataToStore));
      }
    } catch (error: unknown) {
      const { message, isReplaced } = getPendingActionError(error, 'Failed to cancel action');
      if (isReplaced) {
        setIsReplaced(true);
      }
      setResult({
        success: false,
        message,
      });
    } finally {
      setIsLoading(false);
    }
  };

  if (isConfirmed || isCancelled || isReplaced) {
    return (
      <Box sx={{ mt: 2, p: 1.5, borderRadius: 'sm', bgcolor: 'background.level1' }}>
        <Typography
          level="body-sm"
          sx={{ color: result?.success ? 'success.plainColor' : 'danger.plainColor' }}
          data-testid="mcp-confirm-result"
        >
          {result?.message || (isConfirmed ? 'Action completed' : 'Action cancelled')}
        </Typography>
        {result?.url && (
          <Typography level="body-sm" sx={{ mt: 0.5 }}>
            <a href={result.url} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>
              {result.url}
            </a>
          </Typography>
        )}
        {typeof result?.output === 'string' && (
          <Box
            component="pre"
            data-testid="mcp-confirm-output"
            sx={{ m: 0, mt: 1, p: 1, maxHeight: 300, overflow: 'auto', fontSize: 'xs', whiteSpace: 'pre-wrap' }}
          >
            {formatConfirmedOutput(result.output)}
          </Box>
        )}
      </Box>
    );
  }

  if (isExpired) {
    return (
      <Box sx={{ mt: 2, p: 1.5, borderRadius: 'sm', bgcolor: 'warning.softBg' }}>
        <Typography level="body-sm" sx={{ color: 'warning.plainColor' }}>
          This confirmation has expired. Please request the action again.
        </Typography>
      </Box>
    );
  }

  const customConnector = pendingAction.customConnector;
  const blog = !customConnector && isBlogPendingAction(pendingAction.tool) ? blogCardText(pendingAction) : null;
  const toolDisplayName = pendingAction.tool.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());

  return (
    <Box
      sx={{
        mt: 2,
        p: 1.5,
        borderRadius: 'sm',
        bgcolor: 'background.level1',
        border: '1px solid',
        borderColor: 'primary.outlinedBorder',
      }}
    >
      {blog ? (
        <Box data-testid="blog-confirm-card" sx={{ mb: 1.5 }}>
          <Typography level="body-sm" sx={{ fontWeight: 'md' }}>
            {blog.heading}
          </Typography>
          {blog.note && (
            <Typography level="body-xs" sx={{ mt: 0.5 }}>
              {blog.note}
            </Typography>
          )}
          {blog.title && (
            <Typography level="body-sm" sx={{ mt: 1, fontWeight: 'lg' }}>
              {blog.title}
            </Typography>
          )}
          {blog.preview && (
            <Typography
              level="body-sm"
              data-testid="blog-confirm-preview"
              sx={{ mt: 0.5, whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto' }}
            >
              {blog.preview}
            </Typography>
          )}
          {blog.tags && (
            <Typography level="body-xs" sx={{ mt: 0.5 }}>
              Tags: {blog.tags}
            </Typography>
          )}
          {blog.details.map(line => (
            <Typography key={line} level="body-xs" sx={{ mt: 0.5 }}>
              {line}
            </Typography>
          ))}
        </Box>
      ) : (
        <Typography level="body-sm" sx={{ mb: 1.5, fontWeight: 'md' }}>
          Ready to execute: {toolDisplayName}
          {customConnector && ` on ${customConnector.displayName} (${customConnector.urlHost})`}
        </Typography>
      )}
      {customConnector && (
        <Box
          component="pre"
          data-testid="mcp-custom-action-args"
          sx={{ m: 0, mb: 1.5, p: 1, maxHeight: 200, overflow: 'auto', fontSize: 'xs', whiteSpace: 'pre-wrap' }}
        >
          {JSON.stringify(pendingAction.params, null, 2)}
        </Box>
      )}
      {/* display_* params are injected by the built-in wrappers; on a custom action they are model-supplied. */}
      {!customConnector && !blog && (
        <GitHubProjectActionTarget tool={pendingAction.tool} params={pendingAction.params} />
      )}
      <Stack direction="row" spacing={1}>
        <Button
          size="sm"
          color="success"
          variant="solid"
          onClick={handleConfirm}
          loading={isLoading}
          startDecorator="✅"
          data-testid="mcp-confirm-btn"
        >
          {blog?.confirmLabel ?? 'Confirm'}
        </Button>
        <Button
          size="sm"
          color="danger"
          variant="soft"
          onClick={handleCancel}
          loading={isLoading}
          startDecorator="❌"
          data-testid="mcp-cancel-btn"
        >
          Cancel
        </Button>
      </Stack>
      {result && !result.success && (
        <Typography level="body-sm" sx={{ mt: 1, color: 'danger.plainColor' }} data-testid="mcp-confirm-error">
          {result.message}
        </Typography>
      )}
    </Box>
  );
};

// AttachmentDownloadButtons

interface AttachmentDownloadButtonsProps {
  attachmentList: NonNullable<ReplyContainerProps['attachmentList']>;
  sessionId?: string;
}

const AttachmentDownloadButtons: FC<AttachmentDownloadButtonsProps> = ({ attachmentList, sessionId }) => {
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [downloadedIds, setDownloadedIds] = useState<Set<string>>(new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});

  const handleDownload = async (attachment: (typeof attachmentList.attachments)[0]) => {
    if (!sessionId) {
      setErrors(prev => ({ ...prev, [attachment.id]: 'Session not found. Please refresh the page.' }));
      return;
    }

    setDownloadingIds(prev => new Set(prev).add(attachment.id));
    setErrors(prev => {
      const next = { ...prev };
      delete next[attachment.id];
      return next;
    });

    try {
      const response = await api.post(
        '/api/mcp/download-attachment',
        {
          sessionId,
          source: attachmentList.source,
          attachmentId: attachment.id,
          filename: attachment.filename,
        },
        {
          responseType: 'blob',
        }
      );

      const contentType = String(response.headers['content-type'] ?? '');
      if (contentType.includes('application/json')) {
        const errorText = await response.data.text();
        const errorData = JSON.parse(errorText);
        setErrors(prev => ({ ...prev, [attachment.id]: errorData.error || 'Download failed' }));
        return;
      }

      const blob = new Blob([response.data], { type: contentType || 'application/octet-stream' });
      const url = window.URL.createObjectURL(blob);
      const linkEl = document.createElement('a');
      linkEl.href = url;
      linkEl.download = attachment.filename;
      document.body.appendChild(linkEl);
      linkEl.click();
      document.body.removeChild(linkEl);
      window.URL.revokeObjectURL(url);

      setDownloadedIds(prev => new Set(prev).add(attachment.id));
    } catch (error: unknown) {
      const axiosError = error as { response?: { data?: Blob | { error?: string } }; message?: string };
      let errorMessage = 'Download failed';
      if (axiosError.response?.data instanceof Blob) {
        try {
          const errorText = await axiosError.response.data.text();
          const errorData = JSON.parse(errorText);
          errorMessage = errorData.error || errorMessage;
        } catch {
          // Ignore parse error
        }
      } else if (
        axiosError.response?.data &&
        typeof axiosError.response.data === 'object' &&
        'error' in axiosError.response.data
      ) {
        errorMessage = (axiosError.response.data as { error?: string }).error || errorMessage;
      } else if (axiosError.message) {
        errorMessage = axiosError.message;
      }
      setErrors(prev => ({ ...prev, [attachment.id]: errorMessage }));
    } finally {
      setDownloadingIds(prev => {
        const next = new Set(prev);
        next.delete(attachment.id);
        return next;
      });
    }
  };

  const handleDelete = async (attachment: (typeof attachmentList.attachments)[0]) => {
    if (!sessionId) {
      setErrors(prev => ({ ...prev, [attachment.id]: 'Session not found. Please refresh the page.' }));
      return;
    }

    const confluenceLabel = attachmentList.pageTitle
      ? `Confluence page "${attachmentList.pageTitle}"`
      : `Confluence page ${attachmentList.pageId || ''}`;
    const sourceContext =
      attachmentList.source === 'jira' ? `Jira ticket ${attachmentList.issueKey || ''}` : confluenceLabel;
    if (!window.confirm(`Delete "${attachment.filename}" from ${sourceContext}?\n\nThis action cannot be undone.`)) {
      return;
    }

    setDeletingIds(prev => new Set(prev).add(attachment.id));
    setErrors(prev => {
      const next = { ...prev };
      delete next[attachment.id];
      return next;
    });

    try {
      const response = await api.post('/api/mcp/delete-attachment', {
        sessionId,
        attachmentId: attachment.id,
      });

      if (response.data?.success) {
        setDeletedIds(prev => new Set(prev).add(attachment.id));
      } else {
        setErrors(prev => ({ ...prev, [attachment.id]: response.data?.error || 'Deletion failed' }));
      }
    } catch (error: unknown) {
      const axiosError = error as { response?: { data?: { error?: string } }; message?: string };
      const errorMessage = axiosError.response?.data?.error || axiosError.message || 'Deletion failed';
      setErrors(prev => ({ ...prev, [attachment.id]: errorMessage }));
    } finally {
      setDeletingIds(prev => {
        const next = new Set(prev);
        next.delete(attachment.id);
        return next;
      });
    }
  };

  if (!attachmentList.attachments?.length) {
    return null;
  }

  const sourceLabel = attachmentList.source === 'jira' ? 'Jira' : 'Confluence';

  return (
    <Box
      data-testid="attachment-download-list"
      sx={{
        mt: 2,
        p: 1.5,
        borderRadius: 'sm',
        bgcolor: 'background.level1',
        border: '1px solid',
        borderColor: 'neutral.outlinedBorder',
      }}
    >
      <Typography level="body-sm" sx={{ mb: 1.5, fontWeight: 'md' }}>
        📎 {attachmentList.attachments.length} attachment{attachmentList.attachments.length !== 1 ? 's' : ''} from{' '}
        {sourceLabel}
      </Typography>
      <Stack spacing={1}>
        {attachmentList.attachments.map(att => {
          const isDeleted = deletedIds.has(att.id);
          const isDeleting = deletingIds.has(att.id);
          const isBusy = downloadingIds.has(att.id) || isDeleting;

          return (
            <Box
              key={att.id}
              data-testid={`attachment-item-${att.id}`}
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                p: 1,
                borderRadius: 'sm',
                bgcolor: 'background.surface',
                border: '1px solid',
                borderColor: 'divider',
                opacity: isDeleted ? 0.5 : 1,
              }}
            >
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography
                  level="body-sm"
                  sx={{ fontWeight: 'md', textDecoration: isDeleted ? 'line-through' : 'none' }}
                >
                  {att.emoji} {att.filename}
                </Typography>
                <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                  {isDeleted ? 'Deleted' : att.sizeFormatted}
                  {!isDeleted && att.author && ` • by ${att.author}`}
                </Typography>
                {errors[att.id] && (
                  <Typography level="body-xs" sx={{ color: 'danger.plainColor' }}>
                    {errors[att.id]}
                  </Typography>
                )}
              </Box>
              {!isDeleted && (
                <Stack direction="row" spacing={0.5} sx={{ ml: 1, flexShrink: 0 }}>
                  <Button
                    data-testid={`attachment-download-btn-${att.id}`}
                    size="sm"
                    variant={downloadedIds.has(att.id) ? 'soft' : 'outlined'}
                    color={downloadedIds.has(att.id) ? 'success' : 'neutral'}
                    onClick={() => handleDownload(att)}
                    loading={downloadingIds.has(att.id)}
                    disabled={isBusy}
                    startDecorator={downloadedIds.has(att.id) ? '✅' : '⬇️'}
                  >
                    {downloadedIds.has(att.id) ? 'Downloaded' : 'Download'}
                  </Button>
                  <Button
                    data-testid={`attachment-delete-btn-${att.id}`}
                    size="sm"
                    variant="outlined"
                    color="danger"
                    onClick={() => handleDelete(att)}
                    loading={isDeleting}
                    disabled={isBusy}
                    startDecorator={'🗑️'}
                  >
                    Delete
                  </Button>
                </Stack>
              )}
            </Box>
          );
        })}
      </Stack>
    </Box>
  );
};

// UiSideEffectDispatcher

const UiSideEffectDispatcher: FC<{
  effects?: UiSideEffect[];
  completed: boolean;
  dedupeKey: string;
  sessionId?: string;
  /** Another person in a shared notebook sent this turn: its effects are never applied live here. */
  sentByOther?: boolean;
}> = ({ effects, completed, dedupeKey, sessionId, sentByOther = false }) => {
  useEffect(() => {
    if (!completed) {
      // Someone else's turn never arrives live here, so it is replayed once it finishes, which
      // cannot overwrite what this viewer has open.
      if (!sentByOther) noteReplyInFlight(dedupeKey, sessionId);
      return;
    }
    if (!effects?.length) {
      settleReplyInFlight(dedupeKey);
      return;
    }
    // Live only for the first dispatch of a reply this client watched finish; anything else
    // is a replay, once per view of the session. See claimLiveDispatch / claimReplayDispatch.
    if (!sentByOther && claimLiveDispatch(dedupeKey, sessionId)) {
      dispatchUiSideEffects(effects, { live: true, dedupeKey });
    } else if (claimReplayDispatch(dedupeKey, sessionId)) {
      dispatchUiSideEffects(effects, { dedupeKey });
    }
  }, [completed, effects, dedupeKey, sessionId, sentByOther]);

  return null;
};

/**
 * A Research Mode turn's own actions, rendered once for the real quest. Its configurations run
 * tools, which can leave a pending confirmation or UI side effects on the quest, and the cards
 * (comparisonCard) render under synthetic ids these must never act on.
 */
export const ComparisonTurnActions: FC<{ quest: IChatHistoryItem }> = ({ quest }) => {
  const viewerId = useUser(state => state.currentUser)?.id;
  const senderId = quest.promptMeta?.session?.userId;
  const completed = quest.status === 'done';
  return (
    <>
      {quest.pendingAction && completed && (
        <PendingActionButtons pendingAction={quest.pendingAction} messageId={quest.id} sessionId={quest.sessionId} />
      )}
      {quest.id && (
        <UiSideEffectDispatcher
          effects={quest.uiSideEffects}
          completed={completed}
          dedupeKey={quest.id}
          sessionId={quest.sessionId}
          sentByOther={!!senderId && !!viewerId && senderId !== viewerId}
        />
      )}
    </>
  );
};

// ReplyContainer: the main rendering workhorse

const ReplyContainer: FC<ReplyContainerProps> = ({
  showSyntaxHighlight,
  reply,
  thought,
  images = [],
  generatedFiles = [],
  videos = [],
  generationJobs = [],
  audio = [],
  isExpandable = false,
  completed = false,
  settled = completed,
  streaming = false,
  stoppedBeforeReply = false,
  errorCode,
  legacyQuestMasterPlan,
  onSendMessage,
  messageId,
  onEdit,
  agentIds,
  deepResearchState,
  originalPrompt,
  enhancedPrompt,
  promptWasEnhanced,
  promptIntent,
  promptMeta,
  pendingAction,
  attachmentList,
  navigationIntents,
  suggestedChoices,
  attachmentNotices,
  attachmentDelivery,
  turnTiming,
  uiSideEffects,
  replySessionId,
  jupyterNotebook,
  notebookContent,
  comparisonCard = false,
  footnoteScope,
}) => {
  const { currentSessionId } = useSessions();
  const [isEditMode, setIsEditMode] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  // STREAMING AUTO-SCROLL
  const lastContentLengthRef = useRef(0);
  const userScrolledUpRef = useRef(false);
  const autoScrollTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (!contentRef.current || !reply) return;

    const currentContentLength = reply.length;
    const contentElement = contentRef.current;

    if (currentContentLength > lastContentLengthRef.current && !completed) {
      const isNearBottom = contentElement.scrollTop + contentElement.clientHeight >= contentElement.scrollHeight - 100;

      if (isNearBottom && !userScrolledUpRef.current) {
        if (autoScrollTimeoutRef.current) {
          clearTimeout(autoScrollTimeoutRef.current);
        }

        autoScrollTimeoutRef.current = setTimeout(() => {
          if (contentElement && !completed) {
            contentElement.scrollTo({
              top: contentElement.scrollHeight,
              behavior: 'smooth',
            });
          }
        }, 50);
      }
    }

    lastContentLengthRef.current = currentContentLength;
  }, [reply, completed]);

  useEffect(() => {
    const contentElement = contentRef.current;
    if (!contentElement) return;

    const handleScroll = () => {
      if (!contentElement) return;
      const isAtBottom = contentElement.scrollTop + contentElement.clientHeight >= contentElement.scrollHeight - 50;
      userScrolledUpRef.current = !isAtBottom;
      if (completed) {
        userScrolledUpRef.current = false;
      }
    };

    contentElement.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      contentElement.removeEventListener('scroll', handleScroll);
      if (autoScrollTimeoutRef.current) {
        clearTimeout(autoScrollTimeoutRef.current);
      }
    };
  }, [completed]);

  useEffect(() => {
    if (completed) {
      userScrolledUpRef.current = false;
      lastContentLengthRef.current = reply?.length || 0;
    }
  }, [completed, reply?.length]);

  // Edit mode store subscription
  const editingMessageId = useMessageEditMode(s => s.editingMessageId);
  const editTarget = useMessageEditMode(s => s.editTarget);
  const clearEdit = useMessageEditMode(s => s.clearEdit);

  useEffect(() => {
    if (editingMessageId === messageId && editTarget === 'reply') {
      setIsEditMode(true);
      clearEdit();
    }
  }, [editingMessageId, editTarget, messageId, clearEdit]);

  // The reply's react-markdown override map. Everything not listed there renders
  // as a bare semantic tag and is styled by observatory.css.
  const markdownComponents = useMemo(() => createMarkdownComponents(), []);
  const replyRehypePlugins = useMemo((): ReactMarkdownOptions['rehypePlugins'] => [rehypeKatex], []);

  const viewerAvailable = useArtifactViewerAvailable();
  const codeComponent = useMemo(() => createCodeComponent({ viewerAvailable }), [viewerAvailable]);
  const currentReply = reply ?? '';
  const [imageApproval, setImageApproval] = useState(() => ({
    reply: currentReply,
    sources: new Set<string>(),
  }));
  // A rewritten reply needs a new set identity so memoized image blocks also reset their approval.
  const approvedImageSources = currentReply.startsWith(imageApproval.reply) ? imageApproval.sources : new Set<string>();
  if (currentReply !== imageApproval.reply) {
    setImageApproval({ reply: currentReply, sources: approvedImageSources });
  }
  // Callers may pass a fresh onSendMessage each render; a stable wrapper keeps markdownImage, and with it
  // replyComponents, from changing every frame and re-rendering every settled block.
  const onSendMessageRef = useRef(onSendMessage);
  useEffect(() => {
    onSendMessageRef.current = onSendMessage;
  }, [onSendMessage]);
  const sendFromImage = useCallback<typeof onSendMessage>(
    (message, options) => onSendMessageRef.current(message, options),
    []
  );
  const markdownImage = useCallback(
    ({ alt, src }: ComponentProps<'img'>) => (
      <ReplyMarkdownImage
        src={typeof src === 'string' ? src : ''}
        alt={alt}
        onSendMessage={sendFromImage}
        approvedSources={approvedImageSources}
      />
    ),
    [sendFromImage, approvedImageSources]
  );
  const placesById = useMemo(() => placesFromCitables(promptMeta?.citables), [promptMeta?.citables]);
  // Off until the reply is done and the markers can link, so any other reply keeps its `[N]` as ordinary text
  // rather than one element per marker.
  const linksCitationMarkers = shouldLinkCitationMarkers(promptMeta?.citables ?? NO_CITABLES, !!completed);
  const replyRemarkPlugins = useMemo(
    (): ReactMarkdownOptions['remarkPlugins'] => [
      ...assistantReplyRemarkPlugins,
      ...(linksCitationMarkers ? [remarkCitationMarkers] : []),
    ],
    [linksCitationMarkers]
  );
  const replyComponents = useMemo(
    () => ({
      ...markdownComponents,
      code: codeComponent,
      img: markdownImage,
      a: link,
      [CITATION_MARKER_TAG]: CitationMarker,
    }),
    [markdownComponents, codeComponent, markdownImage]
  );
  const footnotePrefix = footnoteScope ?? messageId ?? 'reply';
  const replyRemarkRehypeOptions = useMemo(() => ({ clobberPrefix: `fn-${footnotePrefix}-` }), [footnotePrefix]);

  const cleanReply = useMemo(() => {
    return omitBetweenTags(reply || '', '<think>', '</think>');
  }, [reply]);

  const { settings: userSettings } = useUserSettings();
  const viewerId = useUser(state => state.currentUser)?.id;
  const senderId = promptMeta?.session?.userId;
  const sentByOther = !!senderId && !!viewerId && senderId !== viewerId;
  const { isFeatureEnabled } = useFeatureEnabled();
  const rechartsDisplayMode = isFeatureEnabled('enableArtifacts')
    ? userSettings.rechartsDisplayMode || 'inline'
    : 'inline';

  // How the output-token ceiling affected this reply: an artifact left unclosed (still
  // streaming vs completed-and-truncated), a reply cut off in prose, or one that produced
  // nothing at all before the limit. See replyTruncation.ts for the exact rules.
  const {
    isStreamingArtifact,
    isTruncatedArtifact,
    notice: truncationNotice,
  } = useMemo(
    () =>
      getReplyTruncationState({
        reply: cleanReply,
        completed: !!completed,
        finishReason: promptMeta?.finishReason,
      }),
    [cleanReply, completed, promptMeta?.finishReason]
  );
  // An empty reply sent with a budget below the model's default gets the actionable notice instead.
  const lowOutputBudget = useLowOutputBudget(promptMeta?.model?.name, promptMeta?.model?.parameters?.maxTokens);

  const { artifacts, processedContent } = useMemo(() => {
    if (!cleanReply) return { artifacts: [], processedContent: '' };

    let preprocessedContent = cleanReply;
    if (isStreamingArtifact) {
      const artifactIndex = preprocessedContent.lastIndexOf('<artifact');
      if (artifactIndex !== -1) {
        preprocessedContent = preprocessedContent.substring(0, artifactIndex).trimEnd();
      }
    } else if (isTruncatedArtifact) {
      preprocessedContent = repairTruncatedArtifact(preprocessedContent);
    }

    // Parse explicit <artifact> tags, then promote any bare/fenced HTML document left in the
    // prose (e.g. an "article" reply) so it renders as a previewable artifact rather than raw
    // source - even when the reply also contains an explicit artifact.
    const parseResult = parseArtifactsWithFallback(preprocessedContent, { rechartsDisplayMode });

    return {
      artifacts: parseResult.artifacts,
      processedContent: parseResult.cleanedContent,
    };
  }, [cleanReply, rechartsDisplayMode, isStreamingArtifact, isTruncatedArtifact]);

  // Suspected elision: the model abbreviated the artifact body instead of running out of
  // room, so the stop reason is clean and the truncation banner never fires. Decision logic
  // lives in shouldWarnElidedArtifact (unit-tested); memoized because the local fallback
  // scan walks every artifact body and this component re-renders per streamed token.
  // Depends on the BOOLEAN, not the object: a referentially-fresh but identical
  // `suspectedElision` would otherwise re-run the scan for no change in the answer.
  const hasServerElisionVerdict = !!promptMeta?.suspectedElision;
  const isElidedArtifact = useMemo(
    () =>
      shouldWarnElidedArtifact({
        completed: !!completed,
        isTruncatedArtifact,
        suspectedElision: hasServerElisionVerdict,
        artifacts,
      }),
    [completed, isTruncatedArtifact, hasServerElisionVerdict, artifacts]
  );

  const chessArtifacts = useMemo(() => artifacts.filter(a => a.type === 'chess'), [artifacts]);
  const nonChessArtifacts = useMemo(() => artifacts.filter(a => a.type !== 'chess'), [artifacts]);
  const reactArtifactGroups = useMemo(() => groupReactArtifacts(nonChessArtifacts), [nonChessArtifacts]);

  // Resolved ahead of render so an unparseable board yields null rather than an empty
  // artifact Stack (which would still contribute its margins as a phantom gap).
  const chessBoard = useMemo(() => {
    if (chessArtifacts.length === 0) return null;
    const artifact = chessArtifacts[chessArtifacts.length - 1];
    try {
      const toolChessArtifact = promptMeta?.artifacts?.find(
        (a: { metadata?: Record<string, unknown> }) =>
          a.metadata?.source === 'tool_result' && a.metadata?.artifactType === 'application/vnd.ant.chess'
      );

      const jsonStr = toolChessArtifact ? toolChessArtifact.content : extractChessJson(artifact.content);
      if (!jsonStr) return null;
      const chessData = JSON.parse(jsonStr);
      const rawFen = chessData.fen || chessData.resultingFen;
      if (!rawFen) return null;

      let fenResult: ChessFenResult;
      if (toolChessArtifact) {
        fenResult = { fen: rawFen };
      } else if (currentSessionId) {
        fenResult = validateChessFen(currentSessionId, rawFen, chessData);
      } else {
        fenResult = { fen: rawFen };
      }

      return (
        <InlineChessBoard
          fen={fenResult.fen}
          chessData={chessData}
          fenResult={fenResult}
          onOpenPanel={
            viewerAvailable
              ? () => openChessInSidePanel(fenResult.fen, jsonStr, chessData, currentSessionId ?? undefined)
              : undefined
          }
        />
      );
    } catch {
      return null;
    }
  }, [chessArtifacts, promptMeta?.artifacts, currentSessionId, viewerAvailable]);

  // Track latest chess state per session AND auto-update side panel
  useEffect(() => {
    if (chessArtifacts.length === 0 || !currentSessionId) return;
    const artifact = chessArtifacts[chessArtifacts.length - 1];
    try {
      const toolChessArtifact = promptMeta?.artifacts?.find(
        (a: { metadata?: Record<string, unknown> }) =>
          a.metadata?.source === 'tool_result' && a.metadata?.artifactType === 'application/vnd.ant.chess'
      );

      const jsonStr = toolChessArtifact ? toolChessArtifact.content : extractChessJson(artifact.content);
      if (!jsonStr) return;
      const chessData = JSON.parse(jsonStr);
      const rawFen = chessData.fen || chessData.resultingFen;
      if (!rawFen) return;

      let fen: string;
      if (toolChessArtifact) {
        fen = rawFen;
      } else {
        const fenResult = validateChessFen(currentSessionId, rawFen, chessData);
        fen = fenResult.fen;
      }

      trackChessState(currentSessionId, chessData, fen, jsonStr);

      // The push opens the side panel, so a host without one must not switch its layout to it.
      if (completed && viewerAvailable) {
        pushChessToSidePanel(currentSessionId, fen, jsonStr, chessData);
      }
    } catch (err) {
      console.error('[Chess auto-update] Error:', err);
    }
  }, [chessArtifacts, completed, currentSessionId, promptMeta?.artifacts, viewerAvailable]);

  const { needsTruncation, isExpanded, toggleExpanded, displayContent } = useContentTruncation({
    content: processedContent,
    isEnabled: isExpandable,
  });

  // Reruns a full-content regex pass, so memoize like the other whole-reply
  // transforms above (cleanReply, processedContent) - this component re-renders on
  // every streamed token.
  const mathReadyContent = useMemo(() => promoteInlineLatexDollars(displayContent), [displayContent]);

  // Suggestions belong to the answer that made them, so they render at the foot of
  // the reply body rather than under it - which also means a reply that is nothing
  // BUT suggestions still needs the body to exist to hold them.
  const navSuggestions = completed && navigationIntents && navigationIntents.length > 0 ? navigationIntents : null;
  // Choices need a persisted turn in a session: a click records the pick against both ids.
  const choiceButtons =
    completed && !comparisonCard && suggestedChoices?.options.length && messageId && currentSessionId ? (
      <ReplyChoiceButtons questId={messageId} sessionId={currentSessionId} suggestedChoices={suggestedChoices} />
    ) : null;
  // Partial grounding coverage: the knowledge-base scan behind this reply stopped short of the
  // library. Under the reply, as a quiet line, so it reads as a note rather than a fault; shared by
  // the two render paths below so they cannot drift.
  const retrievalCoverageNotice = promptMeta?.retrievalCoverage?.partial ? (
    <RetrievalCoverageBanner reasons={promptMeta.retrievalCoverage.reasons} />
  ) : null;
  // One row for both, shared by the two render paths below so they cannot drift.
  const replyActions =
    navSuggestions || choiceButtons ? (
      <NavigationButtons navigationIntents={navSuggestions ?? []} leading={choiceButtons} />
    ) : null;

  if (legacyQuestMasterPlan) {
    return <LegacyQuestMasterNote />;
  }

  // Out-of-credits errors render as a plain-language notice with an inline "Add Credits"
  // CTA instead of the dead-end raw error text. `reply` carries the server-authored
  // message (with the credit numbers).
  if (errorCode === 'insufficient_credits') {
    return <InsufficientCreditsNotice message={reply} />;
  }
  if (errorCode === 'admin_ai_budget_exhausted') {
    return <AdminAiBudgetNotice message={reply} />;
  }

  return (
    <Box
      data-testid="ai-response-root-container"
      sx={{
        display: 'flex',
        justifyContent: 'center',
        width: '100%',
        backgroundColor: 'lighten.500',
        flexDirection: 'column',
      }}
    >
      <QuoteActions containerRef={contentRef} />

      {/* Truncated-artifact recovery banner: the response hit the output-token
          limit before the artifact closed. The partial is best-effort recovered into a
          card below the reply; never leak the raw HTML into the bubble. */}
      {truncationNotice === 'artifact' && (
        <Alert
          data-testid="artifact-truncated-warning"
          color="warning"
          variant="soft"
          sx={{ my: 1, flexDirection: 'column', alignItems: 'flex-start', gap: 0.5 }}
        >
          <Typography level="title-sm">⚠️ Artifact was truncated</Typography>
          <Typography level="body-sm">
            This response reached the output length limit before the artifact finished generating. The preview below may
            be incomplete - ask me to regenerate it (or to continue or shorten it) for a complete version.
          </Typography>
        </Alert>
      )}

      {/* Truncation that landed before any artifact tag was emitted. Without this the
          bubble renders blank (or stops mid-sentence) with no explanation at all. */}
      {truncationNotice === 'reply-empty' && lowOutputBudget && <LowOutputBudgetBanner {...lowOutputBudget} />}
      {((truncationNotice === 'reply-empty' && !lowOutputBudget) ||
        truncationNotice === 'reply-partial' ||
        truncationNotice === 'reply-degenerate') && (
        <Alert
          data-testid="reply-truncated-warning"
          color="warning"
          variant="soft"
          sx={{ my: 1, flexDirection: 'column', alignItems: 'flex-start', gap: 0.5 }}
        >
          <Typography level="title-sm">
            {truncationNotice === 'reply-degenerate' ? '⚠️ Response stopped early' : '⚠️ Response was cut off'}
          </Typography>
          <Typography level="body-sm">
            {truncationNotice === 'reply-degenerate'
              ? // Deliberately does NOT say "ask me to continue": continuing from a
                // degenerated tail is what tends to reproduce the loop.
                'This response began repeating itself, so it was stopped early rather than run to the output length limit. The reply above is what completed before that point - rephrasing the request usually works better than continuing.'
              : truncationNotice === 'reply-empty'
                ? 'This response reached the output length limit before it produced any content. Try a smaller or more focused request, or ask for the work in parts.'
                : 'This response reached the output length limit and stopped early. Ask me to continue, or try a smaller or more focused request.'}
          </Typography>
        </Alert>
      )}

      {stoppedBeforeReply && (
        <Alert
          data-testid="reply-stopped-empty-notice"
          color="neutral"
          variant="soft"
          sx={{ my: 1, flexDirection: 'column', alignItems: 'flex-start', gap: 0.5 }}
        >
          <Typography level="title-sm">Stopped before the reply started</Typography>
          <Typography level="body-sm">The model was still thinking, so there was no text to show.</Typography>
        </Alert>
      )}

      {/* Suspected-elision notice: the artifact finished cleanly but its body looks
          abbreviated (placeholder comments, or handlers calling functions that were never
          defined). Deliberately softer than the truncation copy above - this is a heuristic,
          and the artifact below is shown exactly as generated. */}
      {isElidedArtifact && <ArtifactElisionBanner />}

      {/* A knowledge tool can still ground the turn after forced retrieval came back empty. */}
      {promptMeta?.retrievalFloorRejection && !promptMeta.citables?.length && (
        <RetrievalFloorBanner {...promptMeta.retrievalFloorRejection} />
      )}

      {showSyntaxHighlight ? (
        <>
          <HighlightedCode code={processedContent || cleanReply} />
          {/* Repeated rather than hoisted above the branch: the suggestions read as part of
              the reply, so they follow whichever body this view rendered. Edit mode is the
              one body they are deliberately left out of. */}
          {retrievalCoverageNotice}
          {completed && !comparisonCard && (
            <ReplyAccessories questId={messageId} sessionId={currentSessionId ?? undefined} />
          )}
          {replyActions}
        </>
      ) : (
        <>
          <ThoughtBubbles
            content={thought || ''}
            isStreaming={!completed}
            defaultFolded={isExpandable || comparisonCard}
          />
          {deepResearchState && (
            <DeepResearchProgress
              activities={deepResearchState.activities}
              sources={deepResearchState.sources}
              completedSteps={deepResearchState.completedSteps}
              totalExpectedSteps={deepResearchState.totalExpectedSteps}
              researchCompleted={deepResearchState.completed}
              turnDone={settled}
              startTime={deepResearchState.startTime}
              endTime={deepResearchState.endTime}
            />
          )}
          {agentIds && agentIds.length > 0 && <AgentAttribution agentIds={agentIds} sessionId={replySessionId} />}
          {promptMeta?.context?.mementoIds && promptMeta.context.mementoIds.length > 0 && (
            <Box sx={{ mb: 1 }}>
              <MementoIndicator mementoIds={promptMeta.context.mementoIds} />
            </Box>
          )}
          {isEditMode && onEdit ? (
            <EditModeContent
              content={processedContent || cleanReply}
              onCancel={() => setIsEditMode(false)}
              onEdit={(newReply: string) => {
                if (onEdit) {
                  setIsEditMode(false);
                  onEdit(newReply);
                }
              }}
            />
          ) : (
            <>
              {(cleanReply ||
                images.length > 0 ||
                generatedFiles.length > 0 ||
                videos.length > 0 ||
                generationJobs.length > 0 ||
                audio.length > 0 ||
                navSuggestions ||
                retrievalCoverageNotice) && (
                <Box
                  sx={{
                    position: 'relative',
                  }}
                >
                  <Typography
                    data-testid="ai-response-body"
                    // plain, not soft: the reply body is unframed, and Joy's soft
                    // variant would paint its own background once the explicit one
                    // below is gone. The user's prompt keeps its bubble.
                    variant="plain"
                    level="body-md"
                    component="div"
                    sx={{
                      margin: 0,
                      // No padding at all: with the frame gone there is no edge to hold off,
                      // and every side of it stacked on top of a gap that was already
                      // doing the job. The column's own gaps now carry the spacing, and
                      // framed children (code, artifact cards) keep their own padding.
                      padding: 0,
                      backgroundColor: 'transparent',
                      borderRadius: '8px',
                      color: 'text.primary',
                      // Not a horizontal scroll container: wide children (tables,
                      // code blocks) own their own overflow. Making the whole reply
                      // scrollable made Android snap partial-copy selections to whole
                      // block boundaries. Long unbroken tokens wrap instead.
                      overflowWrap: 'anywhere',
                      position: 'relative',
                      scrollBehavior: 'smooth',
                      '& p:last-child': { mb: '0 !important' },
                    }}
                    ref={contentRef}
                  >
                    {originalPrompt && enhancedPrompt && promptWasEnhanced && (
                      <PromptEnhancementBanner
                        originalPrompt={originalPrompt}
                        enhancedPrompt={enhancedPrompt}
                        promptWasEnhanced={promptWasEnhanced}
                        intent={promptIntent}
                      />
                    )}

                    {reply?.includes('BFL image generation') ? (
                      <ImageDisplay
                        error={new Error(reply)}
                        onRetrySuccess={newImageUrl => {
                          images.push(newImageUrl);
                        }}
                      />
                    ) : (
                      <>
                        {images?.length > 0 && (
                          <Box
                            sx={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))',
                              gap: '1rem',
                              width: '100%',
                            }}
                          >
                            <ErrorBoundary fallback={<p>Image failed to load.</p>}>
                              {images.map((image, index) => (
                                <ImageContainer
                                  key={index}
                                  src={image}
                                  index={index}
                                  totalImages={images.length}
                                  images={images}
                                  onSendMessage={onSendMessage}
                                  variant="full"
                                  onNavigate={() => {}}
                                />
                              ))}
                            </ErrorBoundary>
                          </Box>
                        )}

                        {generatedFiles.length > 0 && (
                          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, width: '100%', mt: 1 }}>
                            {generatedFiles.map((file, index) => (
                              <Button
                                key={index}
                                component="a"
                                href={file.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                size="sm"
                                variant="outlined"
                                color="neutral"
                                startDecorator={<InsertDriveFileOutlined sx={{ fontSize: 18 }} />}
                                data-testid="generated-file-download"
                              >
                                {file.name}
                              </Button>
                            ))}
                          </Box>
                        )}

                        {audio.length > 0 && (
                          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, width: '100%', mt: 1 }}>
                            {audio.map((src, index) => (
                              <GeneratedAudioPlayer key={index} src={src} />
                            ))}
                          </Box>
                        )}

                        <GeneratedJobs jobs={generationJobs} />

                        {videos?.length > 0 && (
                          <Box
                            sx={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
                              gap: '1rem',
                              width: '100%',
                              mt: images?.length > 0 ? 2 : 0,
                            }}
                          >
                            <ErrorBoundary fallback={<p>Video failed to load.</p>}>
                              {videos.map((video, index) => (
                                <VideoContainer
                                  key={index}
                                  src={video}
                                  index={index}
                                  totalVideos={videos.length}
                                  videos={videos}
                                  variant="full"
                                  onNavigate={() => {}}
                                />
                              ))}
                            </ErrorBoundary>
                          </Box>
                        )}

                        {isStreamingArtifact && (
                          <Box
                            sx={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 1,
                              p: 2,
                              my: 1,
                              backgroundColor: 'primary.50',
                              borderRadius: 'sm',
                              border: '1px dashed',
                              borderColor: 'primary.200',
                            }}
                          >
                            <Box
                              sx={{
                                width: 16,
                                height: 16,
                                borderRadius: '50%',
                                border: '2px solid',
                                borderColor: 'primary.200',
                                borderTopColor: 'primary.500',
                                animation: 'spin 1s linear infinite',
                                '@keyframes spin': {
                                  '0%': { transform: 'rotate(0deg)' },
                                  '100%': { transform: 'rotate(360deg)' },
                                },
                              }}
                            />
                            <Typography
                              level="body-sm"
                              sx={{ color: 'primary.700' }}
                              data-testid="generating-artifact-indicator"
                            >
                              Generating artifact...
                            </Typography>
                          </Box>
                        )}

                        {displayContent && (
                          // Root scope for observatory.css. It wraps the markdown
                          // and nothing else: the banners, media grids and artifact
                          // chrome are siblings above, and must not inherit the
                          // reading typography or land in the `> *` measure rules.
                          <div className="b4m-md" data-testid="ai-response-markdown">
                            <ReplyCompleteContext.Provider value={!!completed}>
                              <ReplyPlacesContext.Provider value={placesById}>
                                <ReplyCitablesContext.Provider value={promptMeta?.citables ?? NO_CITABLES}>
                                  <StreamingMarkdown
                                    text={mathReadyContent}
                                    streaming={streaming}
                                    components={replyComponents}
                                    remarkPlugins={replyRemarkPlugins}
                                    rehypePlugins={replyRehypePlugins}
                                    remarkRehypeOptions={replyRemarkRehypeOptions}
                                  />
                                </ReplyCitablesContext.Provider>
                              </ReplyPlacesContext.Provider>
                            </ReplyCompleteContext.Provider>
                          </div>
                        )}
                      </>
                    )}

                    {retrievalCoverageNotice}
                    {completed && !comparisonCard && (
                      <ReplyAccessories questId={messageId} sessionId={currentSessionId ?? undefined} />
                    )}
                    {completed && !comparisonCard && <EnableWebSearchAction reply={cleanReply} />}
                    {replyActions}
                  </Typography>
                </Box>
              )}
            </>
          )}
        </>
      )}

      <ExpandCollapseButton needsTruncation={needsTruncation} isExpanded={isExpanded} onToggle={toggleExpanded} />

      {/* Below the reply, not above it. A reader who does not click an inline [N] marker resolves
          it here, so a list above it means reading forward to the marker and then scrolling BACK
          past the answer to resolve it - and citables merge in mid-stream (useStreamingMessageMerge), so a card
          above pushed text the reader had already started reading down the page.

          After the expand control, which belongs to the reply body it truncates, and before
          artifacts, so a tall chart cannot separate a source from the marker that cites it. */}
      {promptMeta?.citables && promptMeta.citables.length > 0 && (
        // The reply only once done, so chips do not reshuffle under the reader as citations stream in.
        // processedContent, not cleanReply: an artifact body the reader never sees must not count as
        // citing a source. Not displayContent either, which is cut to the collapsed view.
        <CitableSources citables={promptMeta.citables} reply={completed ? processedContent : undefined} />
      )}

      {/* Artifacts sit between the reply and the footer. This Stack owns ALL of their
          spacing - 24px above, 8px below, 16px between cards - so individual artifact
          handlers must not carry outer margins of their own. Chess is rendered directly
          (it bypasses the artifact registry) but shares the same rhythm. */}
      {(chessBoard || nonChessArtifacts.length > 0) && (
        <Stack spacing={2} sx={{ mt: 3, mb: 1 }}>
          {chessBoard}
          {nonChessArtifacts.map(artifact => (
            <ArtifactRenderer
              key={`${artifact.type}_${artifact.identifier}_${artifact.startIndex}`}
              artifact={artifact}
              // The full parse's index, chess included, which is what persistence numbers ids by.
              index={artifacts.indexOf(artifact)}
              messageId={messageId ?? 'unknown'}
              sessionId={currentSessionId ?? undefined}
              reactGroup={reactArtifactGroups.get(artifact)}
            />
          ))}
        </Stack>
      )}

      {pendingAction && completed && !comparisonCard && (
        <PendingActionButtons
          pendingAction={pendingAction}
          messageId={messageId}
          sessionId={currentSessionId || undefined}
        />
      )}

      {attachmentList && completed && (
        <AttachmentDownloadButtons attachmentList={attachmentList} sessionId={currentSessionId || undefined} />
      )}

      {/* Deliberately not gated on `completed`: a failed attachment is known before the reply
          starts, and waiting hides it for exactly as long as the model is answering without it. */}
      <AttachmentNotices attachmentNotices={attachmentNotices} attachmentDelivery={attachmentDelivery} />

      {/* Not gated on `completed` either: during a stall the retries are the one thing worth reporting. */}
      <TurnTimingNotice questId={messageId} timing={turnTiming} />

      {messageId && !comparisonCard && (
        <UiSideEffectDispatcher
          effects={uiSideEffects}
          completed={completed}
          dedupeKey={messageId}
          sessionId={replySessionId}
          sentByOther={sentByOther}
        />
      )}

      {notebookContent && completed && !comparisonCard && (
        <NotebookExecutionButtons
          jupyterNotebook={jupyterNotebook}
          notebookContent={notebookContent}
          sessionId={currentSessionId || undefined}
          messageId={messageId}
        />
      )}
    </Box>
  );
};
