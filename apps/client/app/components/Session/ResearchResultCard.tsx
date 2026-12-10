import React, { useCallback, useMemo } from 'react';
import { Box, Chip, IconButton, Sheet, Stack, Tooltip, Typography } from '@mui/joy';
import CopyIcon from '@mui/icons-material/ContentCopy';
import OpenInFullIcon from '@mui/icons-material/OpenInFull';
import type { IChatHistoryItem } from '@bike4mind/common';
import PromptReplies from './PromptReplies';
import { formatTokens, type ResultEntry, type ResultStatus, type ScrollGroup } from './researchModeResults';

export type ResultCardVariant = 'grid' | 'focus' | 'accordion' | 'column' | 'single';

const STATUS_DISPLAY: Record<ResultStatus, { label: string; color: 'success' | 'danger' | 'neutral' }> = {
  done: { label: 'Done', color: 'success' },
  stopped: { label: 'Error', color: 'danger' },
  running: { label: 'Running', color: 'neutral' },
};

export const ResultStatusChip: React.FC<{ status: ResultStatus }> = ({ status }) => (
  <Chip size="sm" variant="soft" color={STATUS_DISPLAY[status].color} data-testid="research-result-status">
    {STATUS_DISPLAY[status].label}
  </Chip>
);

export const ResultStatusDot: React.FC<{ status: ResultStatus }> = ({ status }) => (
  <Box
    component="span"
    role="img"
    aria-label={STATUS_DISPLAY[status].label}
    data-testid="research-result-status-dot"
    data-status={status}
    sx={{
      flex: 'none',
      width: 8,
      height: 8,
      borderRadius: '50%',
      bgcolor: `${STATUS_DISPLAY[status].color}.500`,
    }}
  />
);

/** Title over a muted detail line, as cards, tabs and chips all name a result. */
export const ResultName: React.FC<{ entry: ResultEntry; level?: 'title-sm' | 'title-md' }> = ({
  entry,
  level = 'title-sm',
}) => (
  <Box sx={{ minWidth: 0, textAlign: 'left' }}>
    <Typography level={level} fontWeight="lg" noWrap data-testid="research-result-title">
      {entry.title}
    </Typography>
    {entry.detail && (
      <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="research-result-detail">
        {entry.detail}
      </Typography>
    )}
  </Box>
);

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const noopSend = async () => {};

interface ResearchResultCardProps {
  entry: ResultEntry;
  quest: IChatHistoryItem;
  variant: ResultCardVariant;
  onCopy: () => void;
  onExpand?: () => void;
  actions?: React.ReactNode;
  scrollGroup?: ScrollGroup;
  syncScroll?: boolean;
}

export const ResearchResultCard: React.FC<ResearchResultCardProps> = ({
  entry,
  quest,
  variant,
  onCopy,
  onExpand,
  actions,
  scrollGroup,
  syncScroll = false,
}) => {
  const { configId, result, status, text } = entry;
  const replyQuest = useMemo(
    () => ({
      id: `${quest.id}-${configId}`,
      sessionId: quest.sessionId,
      type: quest.type,
      timestamp: quest.timestamp,
      prompt: quest.prompt,
      replies: text ? [text] : [],
      status,
    }),
    [quest.id, quest.sessionId, quest.type, quest.timestamp, quest.prompt, configId, text, status]
  );
  const bodyRef = useCallback(
    (node: HTMLDivElement | null) => scrollGroup?.attach(configId, node),
    [scrollGroup, configId]
  );

  const scrolls = variant === 'grid' || variant === 'column';
  const tokens = formatTokens(result.completionInfo?.outputTokens);
  const parameters = entry.config?.parameters;

  return (
    <Sheet
      variant={variant === 'accordion' ? 'plain' : 'outlined'}
      data-testid="research-result-card"
      data-config-id={configId}
      data-status={status}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        borderRadius: 'md',
        bgcolor: 'background.surface',
        ...(variant === 'column' && { height: '100%', minHeight: 0 }),
      }}
    >
      <Box sx={{ px: 2, py: 1.25, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Stack direction="row" alignItems="flex-start" spacing={1}>
          <Box sx={{ flex: 1, minWidth: 0 }}>{variant !== 'accordion' && <ResultName entry={entry} />}</Box>
          <Tooltip title="Copy response">
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Copy response"
              data-testid="research-result-copy-btn"
              onClick={onCopy}
            >
              <CopyIcon fontSize="small" />
            </IconButton>
          </Tooltip>
          {onExpand && (
            <Tooltip title="Open full screen">
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label="Open full screen"
                data-testid="research-result-expand-btn"
                onClick={onExpand}
              >
                <OpenInFullIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
        </Stack>
        <Stack direction="row" useFlexGap flexWrap="wrap" gap={0.75} sx={{ mt: 0.75 }}>
          <ResultStatusChip status={status} />
          {entry.model && entry.model !== entry.title && (
            <Chip size="sm" variant="outlined" data-testid="research-result-model-chip">
              {entry.model}
            </Chip>
          )}
          {isFiniteNumber(parameters?.temperature) && (
            <Chip size="sm" variant="outlined">
              T: {parameters?.temperature}
            </Chip>
          )}
          {isFiniteNumber(parameters?.maxTokens) && (
            <Chip size="sm" variant="outlined">
              Max: {parameters?.maxTokens}
            </Chip>
          )}
          {tokens && (
            <Chip size="sm" variant="outlined" data-testid="research-result-tokens">
              {tokens}
            </Chip>
          )}
        </Stack>
      </Box>

      <Box
        ref={bodyRef}
        onScroll={scrollGroup ? event => scrollGroup.scrolled(configId, event.currentTarget, syncScroll) : undefined}
        data-testid="research-result-body"
        sx={{
          px: 2,
          py: 1.5,
          minWidth: 0,
          ...(scrolls && { flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }),
          ...(variant === 'grid' && { maxHeight: 'min(60vh, 640px)' }),
          // The reply breaks long tokens anywhere, which crushes a wide table into split words in a
          // narrow card; keep words whole so the table scrolls in its own wrapper instead.
          '& .b4m-md-table-wrap': { overflowWrap: 'normal' },
        }}
      >
        {status === 'stopped' ? (
          <Typography color="danger" level="body-sm" data-testid="research-result-error">
            Error: {result.error || 'Unknown error'}
          </Typography>
        ) : (
          <PromptReplies messageData={replyQuest} onSendMessage={noopSend} comparisonCard />
        )}
      </Box>

      {actions && (
        <Box
          data-testid="research-result-actions"
          sx={{
            px: 2,
            py: 1,
            display: 'flex',
            justifyContent: 'flex-end',
            flexWrap: 'wrap',
            gap: 1,
            borderTop: '1px solid',
            borderColor: 'divider',
          }}
        >
          {actions}
        </Box>
      )}
    </Sheet>
  );
};

export default ResearchResultCard;
