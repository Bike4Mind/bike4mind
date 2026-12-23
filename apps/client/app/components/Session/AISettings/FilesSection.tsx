import WarningIcon from '@mui/icons-material/Warning';
import DeleteOutline from '@mui/icons-material/DeleteOutline';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import { gray, red } from '@client/app/utils/themes/colors';
import { Box, Chip, chipClasses, CircularProgress, IconButton, Tooltip, Typography } from '@mui/joy';
import type { Theme } from '@mui/joy/styles';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { IFabFileDocument, MimeType, isImageAttachment } from '@bike4mind/common';
import { setKnowledgeViewer } from '@client/app/components/Knowledge/KnowledgeViewer';
import {
  useSessions,
  useSystemPromptFiles,
  useWorkBenchActions,
  useWorkBenchFiles,
} from '@client/app/contexts/SessionsContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useNotebookContextFiles } from '@client/app/hooks/useNotebookContextFiles';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useEffectiveEmbeddingModel } from '@client/app/hooks/data/settings';
import { useReprocessFile } from '@client/app/hooks/data/fabFiles';
import { markRetrying, useRetryVectorize } from '@client/app/hooks/data/useRetryVectorize';
import { getVectorRepairState, getVectorRepairText } from '@client/app/utils/vectorRepairState';
import { VectorRepairIcon } from '@client/app/components/Files/VectorRepairStatus';
import ReplayIcon from '@mui/icons-material/Replay';
import { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import useSessionLayout from '@client/app/hooks/useSessionLayout';
import { useMessageFiles } from '@client/app/hooks/useMessageFiles';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { renameDuplicateFiles } from '@client/app/utils/fabFileUtils';
import { buildSortedKnowledgeItems } from '@client/app/utils/knowledgeViewerSorting';
import { HEADER_ICON_BUTTON_SX } from './headerIconButtonSx';
import { neutralFrame } from '@client/app/components/common/gearRewardStyles';
import { useQueryClient } from '@tanstack/react-query';

import CodeIcon from '@mui/icons-material/Code';
import DescriptionIcon from '@mui/icons-material/Description';
import ErrorIcon from '@mui/icons-material/Error';
import InsertDriveFileIcon from '@mui/icons-material/InsertDriveFile';
import LinkIcon from '@mui/icons-material/Link';
import TableChartIcon from '@mui/icons-material/TableChart';
import MarkdownIcon from '@mui/icons-material/TextSnippet';

// Same frame as a tool card in the Tools dropdown (ToolContainer in ToolsSection) - keep the two in
// sync. Shorter than a tool card (one line, no description), and unlike one the row opens the file,
// so it keeps a hover. Nothing in a row is taller than 24px (icon slot, row actions), so it is 40px.
const FileItemContainer = React.forwardRef<HTMLDivElement, { children: React.ReactNode }>(({ children }, ref) => {
  return (
    <Box
      ref={ref}
      sx={theme => ({
        backgroundColor: theme.palette.mode === 'light' ? gray[0] : theme.palette.background.surface2,
        borderRadius: 5,
        display: 'flex',
        alignItems: 'center',
        // 8px on the right, like the top and bottom: the row's tags and buttons end there.
        p: '8px 8px 8px 12px',
        gap: 2,
        '&:hover': {
          bgcolor: theme.palette.notebooklist.hoverBg,
        },
        transition: 'background-color 0.2s',
      })}
    >
      {children}
    </Box>
  );
});

FileItemContainer.displayName = 'FileItemContainer';

// Row actions (remove, use in this notebook): grey icon that turns full colour on hover, no frame,
// like the dropdown header's buttons.
const ROW_ACTION_SX = {
  ...HEADER_ICON_BUTTON_SX,
  width: 24,
  height: 24,
  minWidth: 24,
  minHeight: 24,
  p: 0,
  m: 0,
} as const;

/** A row's vector repair mark and Retry button; nothing for a file that needs neither. */
function RepairRowSlot({
  file,
  isSharedToMe,
  pending,
  onRetry,
  scope,
}: {
  file: IFabFileDocument;
  isSharedToMe: boolean;
  pending: boolean;
  onRetry: (file: IFabFileDocument) => void;
  scope: 'system' | 'workbench' | 'message';
}) {
  const state = getVectorRepairState(file);
  if (!state) return null;
  return (
    <>
      <Box sx={ROW_SLOT_SX}>
        <VectorRepairIcon fileId={file.id} state={state} isSharedToMe={isSharedToMe} />
      </Box>
      {!isSharedToMe && state !== 'retrying' && (
        <Tooltip title={getVectorRepairText(state, false)} placement="top" arrow>
          <IconButton
            data-testid={`files-section-retry-btn-${scope}-${file.id}`}
            aria-label={`Retry making ${file.fileName} searchable`}
            size="sm"
            variant="plain"
            color="neutral"
            disabled={state === 'repairing' || pending}
            onClick={e => {
              e.stopPropagation();
              onRetry(file);
            }}
            sx={REPROCESS_BUTTON_SX}
          >
            <ReplayIcon sx={{ fontSize: ROW_ICON_SIZE }} />
          </IconButton>
        </Tooltip>
      )}
    </>
  );
}

// A row's status marks (processing error, reprocess, spinners) take the same 24px slots as its
// buttons, in one group at the row's end, so they line up from row to row.
const ROW_END_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  ml: 'auto',
  flexShrink: 0,
  // A tag keeps 8px from the marks and buttons after it.
  [`& > .${chipClasses.root}:not(:last-child)`]: { mr: '4px' },
} as const;
const ROW_SLOT_SX = {
  width: 24,
  height: 24,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
} as const;
const ROW_ICON_SIZE = '0.875rem';
const ROW_SPINNER_SX = {
  '--CircularProgress-size': '14px',
  '--CircularProgress-trackThickness': '2px',
  '--CircularProgress-progressThickness': '2px',
} as const;
// Like the row's other buttons (no frame on hover), in red: it deepens on hover.
const REPROCESS_BUTTON_SX = {
  ...ROW_ACTION_SX,
  '--variant-plainColor': red[400],
  '--variant-plainHoverColor': red[600],
  '--variant-plainHoverBg': 'transparent',
  '--variant-plainActiveBg': 'transparent',
  color: red[400],
  '&:hover': { backgroundColor: 'transparent', color: red[600] },
} as const;

// A row's tag ("One message", "System prompt"): the neutral frame of the sidenav's and Gears
// page's tags (gearRewardStyles), as tall as the row's buttons.
const ROW_TAG_SX = (theme: Theme) =>
  ({
    ...neutralFrame(theme),
    '--Chip-minHeight': '24px',
    fontSize: '13px',
    fontWeight: 400,
    color: 'text.secondary',
    flexShrink: 0,
  }) as const;

const mimeTypeToIcon: Record<MimeType | 'default', React.JSX.Element | undefined> = {
  'text/plain': <DescriptionIcon />,
  'application/pdf': <InsertDriveFileIcon />,
  'text/csv': <TableChartIcon />,
  'application/json': <CodeIcon />,
  'text/html': <LinkIcon />,
  'text/markdown': <MarkdownIcon />,
  default: <InsertDriveFileIcon />,
};

const getIconForMimeType = (mimeType?: MimeType | string, file?: IFabFileDocument): React.ReactNode => {
  // All icons/images will be wrapped in a fixed-size container for alignment
  const containerSize = 20;
  if (mimeType?.startsWith('image/') && file && (file.fileUrl || file.presignedUrl)) {
    const imageUrl = file.fileUrl || file.presignedUrl;
    return (
      <Box
        sx={{
          width: containerSize,
          height: containerSize,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <Box
          component="img"
          src={imageUrl}
          alt={file.fileName}
          sx={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            borderRadius: '4px',
            display: 'block',
          }}
        />
      </Box>
    );
  }
  // For SVG icons, center and size them in the same container
  const icon = mimeType ? mimeTypeToIcon[mimeType as MimeType] || mimeTypeToIcon['default'] : mimeTypeToIcon['default'];
  return (
    <Box
      sx={{
        width: containerSize,
        height: containerSize,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {icon
        ? React.cloneElement(icon, {
            sx: {
              color: (theme: any) => `${theme.palette.text.primary}80`,
              fontSize: '16px',
              flexShrink: 0,
            },
          })
        : icon}
    </Box>
  );
};

// Helper to check if a file was likely auto-detected as plain text
const isAutoDetectedText = (file: IFabFileDocument): boolean => {
  if (file.mimeType !== 'text/plain') return false;
  if (!file.fileName.includes('.')) return true;
  if (file.fileName.endsWith('.txt')) {
    return file.fileName.indexOf('.') === file.fileName.lastIndexOf('.');
  }
  return false;
};

interface FilesSectionProps {
  model: string;
  onEmbeddingMismatchChange?: (hasEmbeddingMismatches: boolean) => void;
}

const FilesSection: React.FC<FilesSectionProps> = ({ model, onEmbeddingMismatchChange }) => {
  const { currentSessionId, currentSession } = useSessions();
  const workBenchFiles = useWorkBenchFiles(currentSessionId || undefined);
  const { setWorkBenchFiles } = useWorkBenchActions();
  const { systemFiles, globalSystemFileIds, userSystemFileIds } = useSystemPromptFiles();
  const { addToNotebookContext, removeFromNotebookContext, isPending } = useNotebookContextFiles();
  const [loadingChip, setLoadingChip] = useState<{ [id: string]: boolean }>({});
  const [reprocessingFiles, setReprocessingFiles] = useState<{ [id: string]: boolean }>({});
  const isAnyFileReprocessing = Object.values(reprocessingFiles).some(Boolean);
  const { currentUser } = useUser();
  const modelInfo = useModelInfo()?.data?.find(m => m.id === model);
  const effectiveEmbeddingModel = useEffectiveEmbeddingModel();
  const reprocessFile = useReprocessFile();
  const retryVectorize = useRetryVectorize();
  const retriedIds = useRef(new Set<string>());
  const queryClient = useQueryClient();
  const { subscribeToAction } = useWebsocket();

  // Files attached to individual messages
  const messageFiles = useMessageFiles(currentSessionId);

  // Get pending message files and artifacts from session layout store
  const pendingMessageFilesRaw = useSessionLayout(s => s.pendingMessageFiles);
  const pendingMessageFiles = useMemo(() => pendingMessageFilesRaw || [], [pendingMessageFilesRaw]);
  const recentArtifacts = useSessionLayout(s => s.recentArtifacts);

  // Memoize sorted knowledge items for consistent ordering
  const sortedKnowledgeItems = useMemo(
    () => buildSortedKnowledgeItems(workBenchFiles, systemFiles, messageFiles, pendingMessageFiles, recentArtifacts),
    [workBenchFiles, systemFiles, messageFiles, pendingMessageFiles, recentArtifacts]
  );

  const isOwnNotebook = useMemo(() => {
    return currentSession?.userId === currentUser?.id || !currentSession;
  }, [currentSession, currentUser]);

  // Does this file's vectors live in a different space than the one this deployment would query
  // with? Compared against the EFFECTIVE model, not the advertised `defaultEmbeddingModel` setting:
  // on a stage that fell back to the keyless embedder the corpus carries the fallback's label, and
  // comparing against the advertised model flags every healthy file with a mismatch badge whose
  // reprocess button re-runs the same fallback and re-stamps the same label - an unclearable
  // warning. Unknown effective model -> no badge, rather than a badge we cannot substantiate.
  const hasEmbeddingMismatch = useCallback(
    (file: IFabFileDocument) => {
      return file.embeddingModel && effectiveEmbeddingModel && file.embeddingModel !== effectiveEmbeddingModel;
    },
    [effectiveEmbeddingModel]
  );

  // Handle reprocessing file with new embedding model
  const handleReprocessFile = useCallback(
    (file: IFabFileDocument) => {
      setReprocessingFiles(prev => ({ ...prev, [file.id]: true }));

      // Check if this is a system file
      const isSystemFile = systemFiles.some(sysFile => sysFile.id === file.id);

      reprocessFile.mutate(file.id, {
        onSuccess: () => {
          // Only the queue ack - the rebuild runs async, so say started, not done.
          toast.success(`Re-processing "${file.fileName}" - it will be re-embedded with the current model`);
          setReprocessingFiles(prev => ({ ...prev, [file.id]: false }));

          // /api/files/reprocess has cleared the flags server-side; mirror that rather than
          // claiming completion. The update_file_chunk_vector_status subscriber below is what
          // observes the actual completion/failure and reconciles both stores - this optimistic
          // write just covers the gap until that message arrives.
          // isChunking is what the disabled predicates below read, so setting it keeps the button
          // from re-arming mid-rebuild; a second click would be a second real reset + re-embed.
          const markPending = (f: IFabFileDocument) =>
            f.id === file.id ? { ...f, vectorized: false, chunked: false, isChunking: true } : f;

          if (isSystemFile) {
            // No follow-up invalidation here: ['system-prompt-files', allSystemFileIds]
            // (SessionsContext) is active while this panel is open, so a refetch would replace this
            // row with server state that already reads isChunking:false - resetChunkStateByIds
            // writes it - and re-arm the button mid-rebuild, which is exactly what markPending
            // exists to prevent. Real completion is handled by the subscriber below instead.
            queryClient.setQueriesData({ queryKey: ['system-prompt-files'], exact: false }, (oldData: any) => {
              if (Array.isArray(oldData)) {
                return oldData.map(markPending);
              }
              return oldData;
            });
          }

          // Membership, not either/or: a file can be in BOTH lists at once - the notebook's
          // knowledgeIds and Profile -> System Prompts - and each list renders its own reprocess
          // button. Marking only one store leaves the other row armed on a rebuild already in
          // flight, and /api/files/reprocess has no rate limit, so every extra click buys a real
          // reset plus a real re-embed of the same document.
          if (currentSessionId && workBenchFiles.some(f => f.id === file.id)) {
            setWorkBenchFiles(currentSessionId, prevFiles => prevFiles.map(markPending));
          }
        },
        onError: (error: any) => {
          toast.error(`Failed to reprocess file: ${error?.message || 'Unknown error'}`);
          setReprocessingFiles(prev => ({ ...prev, [file.id]: false }));
        },
      });
    },
    [reprocessFile, currentSessionId, setWorkBenchFiles, systemFiles, workBenchFiles, queryClient]
  );

  const handleRetryVectorize = useCallback(
    (file: IFabFileDocument) => {
      retryVectorize.mutate(file.id, {
        onSuccess: () => {
          retriedIds.current.add(file.id);
          const mark = (f: IFabFileDocument) => (f.id === file.id ? markRetrying(f) : f);
          queryClient.setQueriesData(
            { queryKey: ['system-prompt-files'], exact: false },
            (oldData: IFabFileDocument[] | undefined) => (Array.isArray(oldData) ? oldData.map(mark) : oldData)
          );
          if (currentSessionId && workBenchFiles.some(f => f.id === file.id)) {
            setWorkBenchFiles(currentSessionId, prevFiles => prevFiles.map(mark));
          }
        },
      });
    },
    [retryVectorize, currentSessionId, setWorkBenchFiles, workBenchFiles, queryClient]
  );

  // Reconciles this panel once a reprocess actually finishes - the optimistic markPending
  // write above only covers the gap until this arrives. The message carries no
  // embeddingModel (see UpdateFabFileChunkVectorStatusAction), so a successful rebuild is
  // reconciled with a fresh fetch rather than a field copy - that's the only way the
  // mismatch badge (keyed on file.embeddingModel) can actually clear.
  useEffect(() => {
    const unsubscribe = subscribeToAction('update_file_chunk_vector_status', async msg => {
      if (msg.action !== 'update_file_chunk_vector_status') return;

      const isSystemFile = systemFiles.some(f => f.id === msg.fabFileId);
      const isWorkbenchFile = workBenchFiles.some(f => f.id === msg.fabFileId);
      if (!isSystemFile && !isWorkbenchFile) return;

      // Membership, not either/or, mirrors handleReprocessFile above: a file can be in BOTH the
      // system and workbench lists at once, and each list renders its own row that markPending set
      // pending independently. Reconciling only one store here would leave the other stuck.
      const clearPending = (f: IFabFileDocument) =>
        f.id === msg.fabFileId ? { ...f, isChunking: false, isVectorizing: false } : f;

      // A failed Retry refetches too, so its row drops the optimistic "retrying" marks.
      const retryFailed = msg.vectorizeStatus === 'failed' && retriedIds.current.has(msg.fabFileId);
      if (retryFailed) toast.error(msg.failedMessage || 'Failed to reprocess file');

      if (msg.vectorizeStatus === 'complete' || retryFailed) {
        let freshFile: IFabFileDocument;
        try {
          freshFile = await getFabFileByIdFromServer(msg.fabFileId);
        } catch (error) {
          console.error(`Failed to refresh fabFile ${msg.fabFileId} after reprocess`, error);
          toast.error('Failed to refresh file after reprocess');
          if (isSystemFile) {
            queryClient.setQueriesData({ queryKey: ['system-prompt-files'], exact: false }, (oldData: any) => {
              if (Array.isArray(oldData)) {
                return oldData.map(clearPending);
              }
              return oldData;
            });
          }
          if (isWorkbenchFile && currentSessionId) {
            setWorkBenchFiles(currentSessionId, prevFiles => prevFiles.map(clearPending));
          }
          return;
        }

        if (isSystemFile) {
          queryClient.setQueriesData({ queryKey: ['system-prompt-files'], exact: false }, (oldData: any) => {
            if (Array.isArray(oldData)) {
              return oldData.map((f: IFabFileDocument) => (f.id === freshFile.id ? freshFile : f));
            }
            return oldData;
          });
        }
        if (isWorkbenchFile && currentSessionId) {
          setWorkBenchFiles(currentSessionId, prevFiles => prevFiles.map(f => (f.id === freshFile.id ? freshFile : f)));
        }
      } else if (msg.chunkStatus === 'failed' || msg.vectorizeStatus === 'failed') {
        toast.error(msg.failedMessage || 'Failed to reprocess file');

        if (isSystemFile) {
          queryClient.setQueriesData({ queryKey: ['system-prompt-files'], exact: false }, (oldData: any) => {
            if (Array.isArray(oldData)) {
              return oldData.map(clearPending);
            }
            return oldData;
          });
        }
        if (isWorkbenchFile && currentSessionId) {
          setWorkBenchFiles(currentSessionId, prevFiles => prevFiles.map(clearPending));
        }
      }
    });

    return unsubscribe;
  }, [subscribeToAction, systemFiles, workBenchFiles, currentSessionId, setWorkBenchFiles, queryClient]);

  // Check if the file is supported by the model
  const fileSupported = useCallback(
    (file: IFabFileDocument) => {
      let supported = true;
      if (modelInfo?.type === 'text') {
        if (!modelInfo?.supportsVision && isImageAttachment(file.mimeType)) {
          supported = false;
        }
      } else if (modelInfo?.type === 'image') {
        if (isImageAttachment(file.mimeType)) {
          if (!modelInfo?.supportsImageVariation) {
            supported = false;
          }
        } else {
          supported = false;
        }
      }
      return supported;
    },
    [modelInfo]
  );

  // Remove from notebook context. This does NOT delete the file - it reappears with the
  // "One message" tag if it was ever sent - so the affordance says "remove from notebook",
  // not "delete".
  const handleRemove = useCallback(
    (id: string) => {
      setLoadingChip(prev => ({ ...prev, [id]: true }));
      void removeFromNotebookContext(currentSessionId, id)
        .then(written => {
          if (written) toast.success('Removed from notebook context');
        })
        .catch(() => {})
        .finally(() => setLoadingChip(prev => ({ ...prev, [id]: false })));
    },
    [currentSessionId, removeFromNotebookContext]
  );

  const handlePromote = useCallback(
    (file: IFabFileDocument) => {
      // An explicit user gesture, so project propagation keeps its default.
      void addToNotebookContext(currentSessionId, file)
        .then(written => {
          if (written) toast.success(`"${file.fileName}" is now available to this whole notebook`);
        })
        .catch(() => {
          // Already rolled back and surfaced by the hook.
        });
    },
    [currentSessionId, addToNotebookContext]
  );

  const handleClick = useCallback(
    (index: number) => {
      // First force clear any existing artifact data
      setSessionLayout({
        layout: 'vertical',
        selectedArtifactId: undefined,
        artifactData: undefined,
      });

      // Find the file at the clicked index in the original order
      const clickedFile = workBenchFiles[index];
      // Find its position in the sorted items list
      const sortedIndex = sortedKnowledgeItems.findIndex(item => item.id === clickedFile.id);

      // setTimeout lets the layout change settle before setting the tab index
      if (sortedIndex !== -1) {
        setTimeout(() => {
          setKnowledgeViewer({ selectedTabIndex: sortedIndex });
        }, 0);
      }
    },
    [workBenchFiles, sortedKnowledgeItems]
  );

  const handleSystemFileClick = useCallback(
    (systemFile: IFabFileDocument) => {
      // First force clear any existing artifact data
      setSessionLayout({
        layout: 'vertical',
        selectedArtifactId: undefined,
        artifactData: undefined,
      });

      // Find the system file in the sorted list (using system- prefix)
      const systemFileIndex = sortedKnowledgeItems.findIndex(item => item.id === `system-${systemFile.id}`);

      // setTimeout lets the layout change settle before setting the tab index
      if (systemFileIndex !== -1) {
        setTimeout(() => {
          setKnowledgeViewer({ selectedTabIndex: systemFileIndex });
        }, 0);
      }
    },
    [sortedKnowledgeItems]
  );

  // Helper to determine if a system file is global or user-specific
  const getSystemFileType = (fileId: string) => {
    const isGlobal = globalSystemFileIds.includes(fileId);
    const isUser = userSystemFileIds.includes(fileId);

    if (isGlobal && isUser) return 'duplicate';
    if (isGlobal) return 'global';
    return 'user';
  };

  const allFiles = [...workBenchFiles, ...systemFiles];
  // messageFiles counts toward the gate below: a notebook whose only files are
  // message-scoped would otherwise render nothing, which is exactly the notebook whose
  // files need promoting.
  const totalFileCount = allFiles.length + messageFiles.length;
  // Check if any files have embedding mismatches
  const hasEmbeddingMismatches = useMemo(() => {
    return [...workBenchFiles, ...systemFiles].some(file => hasEmbeddingMismatch(file));
  }, [workBenchFiles, systemFiles, hasEmbeddingMismatch]);

  // Notify parent component when embedding mismatch status changes
  useEffect(() => {
    onEmbeddingMismatchChange?.(hasEmbeddingMismatches);
  }, [hasEmbeddingMismatches, onEmbeddingMismatchChange]);

  if (totalFileCount === 0) return null;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      {/* System Files Section */}
      {systemFiles.length > 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {systemFiles.map((file: IFabFileDocument) => {
            const systemType = getSystemFileType(file.id);
            const embeddingMismatch = hasEmbeddingMismatch(file);
            let tooltipText =
              systemType === 'duplicate'
                ? `${file.fileName} (Duplicate: Global + User System Prompt)`
                : systemType === 'global'
                  ? `${file.fileName} (Global System Prompt)`
                  : `${file.fileName} (User System Prompt)`;

            if (embeddingMismatch) {
              tooltipText = `${file.fileName} (Different embedding model: ${file.embeddingModel})`;
            }

            return (
              <Tooltip key={file.id} title={tooltipText} placement="top" arrow>
                <FileItemContainer>
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      cursor: 'pointer',
                      flex: 1,
                      minWidth: 0,
                      transition: 'all 0.15s ease-in-out',
                    }}
                    onClick={() => handleSystemFileClick(file)}
                  >
                    {getIconForMimeType(file.mimeType, file)}
                    <Typography level="body-sm" noWrap sx={{ color: theme => theme.palette.text.primary, flex: 1 }}>
                      {file.fileName.length > 30 ? `${file.fileName.slice(0, 30)}...` : file.fileName}
                    </Typography>
                  </Box>
                  <Box sx={ROW_END_SX}>
                    {file.error && !getVectorRepairState(file) && (
                      <Tooltip title={file.error} placement="top" arrow>
                        <Box sx={ROW_SLOT_SX} data-testid={`files-section-error-system-${file.id}`}>
                          <WarningIcon sx={{ fontSize: ROW_ICON_SIZE, color: red[400] }} />
                        </Box>
                      </Tooltip>
                    )}
                    <RepairRowSlot
                      file={file}
                      isSharedToMe={currentUser != null && file.userId !== currentUser.id}
                      pending={retryVectorize.isPending}
                      onRetry={handleRetryVectorize}
                      scope="system"
                    />
                    {embeddingMismatch && (
                      <Tooltip
                        title="Click here to reprocess this system file for better search and analysis results."
                        placement="top"
                        arrow
                      >
                        <IconButton
                          data-testid={`files-section-reprocess-btn-system-${file.id}`}
                          size="sm"
                          variant="plain"
                          color="danger"
                          disabled={isAnyFileReprocessing || file.isChunking || file.isVectorizing}
                          onClick={e => {
                            e.stopPropagation();
                            handleReprocessFile(file);
                          }}
                          sx={REPROCESS_BUTTON_SX}
                        >
                          {reprocessingFiles[file.id] || file.isChunking ? (
                            <CircularProgress size="sm" sx={ROW_SPINNER_SX} />
                          ) : (
                            <ErrorIcon sx={{ fontSize: ROW_ICON_SIZE }} />
                          )}
                        </IconButton>
                      </Tooltip>
                    )}
                    <Tooltip
                      title={
                        systemType === 'duplicate'
                          ? "In your organization's system prompt and your own, sent with every chat"
                          : systemType === 'user'
                            ? 'From your system prompt settings, sent with every chat'
                            : "From your organization's system prompt, sent with every chat"
                      }
                      placement="top"
                      arrow
                    >
                      <Chip
                        size="sm"
                        variant="soft"
                        color="neutral"
                        data-testid={`files-section-system-chip-${file.id}`}
                        sx={ROW_TAG_SX}
                      >
                        System prompt
                      </Chip>
                    </Tooltip>
                  </Box>
                </FileItemContainer>
              </Tooltip>
            );
          })}
        </Box>
      )}

      {/* Notebook files section */}
      {workBenchFiles.length > 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {renameDuplicateFiles(workBenchFiles).map((file, index) => {
            const autoDetected = isAutoDetectedText(file);
            const supported = fileSupported(file);
            const embeddingMismatch = hasEmbeddingMismatch(file);
            let tooltipText = file.fileName;

            if (!supported) {
              tooltipText = 'Selected model does not support this file type';
            } else if (embeddingMismatch) {
              tooltipText = `${file.fileName} (Different embedding model: ${file.embeddingModel})`;
            } else if (autoDetected) {
              tooltipText = `${file.fileName} (Auto-detected as plain text)`;
            }

            return (
              <Tooltip key={file.id} title={tooltipText} placement="top" arrow>
                <FileItemContainer>
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      cursor: 'pointer',
                      flex: 1,
                      minWidth: 0,
                      transition: 'all 0.15s ease-in-out',
                    }}
                    onClick={() => handleClick(index)}
                  >
                    {getIconForMimeType(file.mimeType, file)}
                    <Typography
                      level="body-sm"
                      noWrap
                      sx={{ color: theme => theme.palette.text.primary, flex: 1 }}
                      data-testid="session-file-list"
                    >
                      {file.fileName.length > 30 ? `${file.fileName.slice(0, 30)}...` : file.fileName}
                    </Typography>
                  </Box>
                  <Box sx={ROW_END_SX}>
                    {autoDetected && (
                      <Tooltip title="Read as plain text" placement="top" arrow>
                        <Chip
                          size="sm"
                          variant="soft"
                          color="neutral"
                          data-testid={`files-section-plain-text-chip-${file.id}`}
                          sx={ROW_TAG_SX}
                        >
                          Plain text
                        </Chip>
                      </Tooltip>
                    )}
                    {file.error && !getVectorRepairState(file) && (
                      <Tooltip title={file.error} placement="top" arrow>
                        <Box sx={ROW_SLOT_SX} data-testid={`files-section-error-workbench-${file.id}`}>
                          <WarningIcon sx={{ fontSize: ROW_ICON_SIZE, color: red[400] }} />
                        </Box>
                      </Tooltip>
                    )}
                    <RepairRowSlot
                      file={file}
                      isSharedToMe={currentUser != null && file.userId !== currentUser.id}
                      pending={retryVectorize.isPending}
                      onRetry={handleRetryVectorize}
                      scope="workbench"
                    />
                    {embeddingMismatch && (
                      <Tooltip
                        title="Click here to reprocess this file for better search and analysis results."
                        placement="top"
                        arrow
                      >
                        <IconButton
                          data-testid={`files-section-reprocess-btn-workbench-${file.id}`}
                          size="sm"
                          variant="plain"
                          color="danger"
                          disabled={isAnyFileReprocessing || file.isChunking || file.isVectorizing}
                          onClick={e => {
                            e.stopPropagation();
                            handleReprocessFile(file);
                          }}
                          sx={REPROCESS_BUTTON_SX}
                        >
                          {reprocessingFiles[file.id] || file.isChunking ? (
                            <CircularProgress size="sm" sx={ROW_SPINNER_SX} />
                          ) : (
                            <ErrorIcon sx={{ fontSize: ROW_ICON_SIZE }} />
                          )}
                        </IconButton>
                      </Tooltip>
                    )}
                    {(file.userId === currentUser?.id || isOwnNotebook) &&
                      (loadingChip[file?.id] ? (
                        <Box sx={ROW_SLOT_SX}>
                          <CircularProgress size="sm" sx={ROW_SPINNER_SX} />
                        </Box>
                      ) : (
                        <IconButton
                          size="sm"
                          variant="plain"
                          color="neutral"
                          data-testid={`files-section-remove-btn-${file.id}`}
                          aria-label={`Remove ${file.fileName} from this chat`}
                          onClick={e => {
                            e.stopPropagation();
                            handleRemove(file.id);
                          }}
                          sx={ROW_ACTION_SX}
                        >
                          <DeleteOutline sx={{ fontSize: ROW_ICON_SIZE }} />
                        </IconButton>
                      ))}
                  </Box>
                </FileItemContainer>
              </Tooltip>
            );
          })}
        </Box>
      )}

      {/* In the same list as the notebook's files, no heading: the "One message" tag says how they differ. */}
      {messageFiles.length > 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }} data-testid="files-section-message-files-group">
          {messageFiles.map((file: IFabFileDocument) => (
            <Tooltip
              key={file.id}
              title={`${file.fileName} - only sent with the message it was attached to`}
              placement="top"
              arrow
            >
              <FileItemContainer>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
                  {getIconForMimeType(file.mimeType, file)}
                  <Typography
                    level="body-sm"
                    noWrap
                    data-testid="session-file-list"
                    sx={{ color: 'text.primary', flex: 1, minWidth: 0 }}
                  >
                    {file.fileName}
                  </Typography>
                </Box>
                <Box sx={ROW_END_SX}>
                  <RepairRowSlot
                    file={file}
                    isSharedToMe={currentUser != null && file.userId !== currentUser.id}
                    pending={retryVectorize.isPending}
                    onRetry={handleRetryVectorize}
                    scope="message"
                  />
                  <Tooltip title="Sent only with the message it was attached to" placement="top" arrow>
                    <Chip
                      size="sm"
                      variant="soft"
                      color="neutral"
                      data-testid={`files-section-message-scope-chip-${file.id}`}
                      sx={ROW_TAG_SX}
                    >
                      One message
                    </Chip>
                  </Tooltip>
                  {(file.userId === currentUser?.id || isOwnNotebook) && (
                    <Tooltip
                      title={
                        isImageAttachment(file.mimeType)
                          ? 'Send with every message in this chat. An image costs tokens each time it is sent.'
                          : 'Send with every message in this chat'
                      }
                      placement="top"
                      arrow
                    >
                      <IconButton
                        size="sm"
                        variant="plain"
                        color="neutral"
                        disabled={isPending(file.id)}
                        data-testid={`files-section-promote-btn-${file.id}`}
                        onClick={e => {
                          e.stopPropagation();
                          handlePromote(file);
                        }}
                        sx={ROW_ACTION_SX}
                      >
                        {isPending(file.id) ? (
                          <CircularProgress size="sm" sx={ROW_SPINNER_SX} />
                        ) : (
                          <PushPinOutlinedIcon sx={{ fontSize: ROW_ICON_SIZE }} />
                        )}
                      </IconButton>
                    </Tooltip>
                  )}
                </Box>
              </FileItemContainer>
            </Tooltip>
          ))}
        </Box>
      )}
    </Box>
  );
};

export default FilesSection;
