import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionGroup,
  AccordionSummary,
  Box,
  Button,
  Grid,
  IconButton,
  Sheet,
  Stack,
  Tab,
  TabList,
  Tabs,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/joy';
import AccordionIcon from '@mui/icons-material/UnfoldMore';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CopyIcon from '@mui/icons-material/ContentCopy';
import ExportIcon from '@mui/icons-material/Download';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import GridIcon from '@mui/icons-material/GridView';
import MetricsIcon from '@mui/icons-material/Speed';
import ScienceIcon from '@mui/icons-material/Science';
import SettingsIcon from '@mui/icons-material/Settings';
import SyncIcon from '@mui/icons-material/Sync';
import SyncDisabledIcon from '@mui/icons-material/SyncDisabled';
import TabsIcon from '@mui/icons-material/Tab';
import UncheckedIcon from '@mui/icons-material/RadioButtonUnchecked';
import type { ChatModelName, IChatHistoryItem } from '@bike4mind/common';
import { toast } from 'sonner';
import type { ResearchModeConfiguration } from '../../types/ResearchMode';
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard';
import { ComparisonTurnActions } from './PromptReplies';
import { scaledPx } from '@client/app/utils/pxToRem';
import ResearchCompareModal, { type CompareLayout } from './ResearchCompareModal';
import ResearchResultCard, {
  ResultName,
  ResultStatusChip,
  ResultStatusDot,
  type ResultCardVariant,
} from './ResearchResultCard';
import {
  GRID_GAP_PX,
  arrowStep,
  createScrollGroup,
  finiteOrZero,
  formatTokens,
  gridColumnCount,
  resolveResultNames,
  resultStatus,
  wrapIndex,
  type ResearchModeResult,
  type ResultEntry,
  type ScrollGroup,
} from './researchModeResults';

interface ResearchModeResponseDisplayProps {
  quest: IChatHistoryItem;
  configurations: ResearchModeConfiguration[];
  results: ResearchModeResult[];
  streamingResults?: Map<string, string>;
  /** Model id to its catalog display name; ids pass through without it. */
  getModelDisplayName?: (modelId: string) => string;
  onExport?: (results: ResearchModeResult[]) => void;
  onSelectResponse?: (
    configId: string,
    response: string,
    modelInfo: { model?: string; label?: string }
  ) => Promise<void>;
  onDeselectResponse?: () => Promise<void>;
  selectedConfigId?: string;
  onUseModel?: (config: ResearchModeConfiguration) => void;
}

type ViewMode = 'tabs' | 'grid' | 'accordion';

// Must match the attribute ChatHistory puts on the conversation scroller.
const CHAT_PANE_SELECTOR = '[data-chat-pane]';
const PANE_GUTTER_PX = 24;
const MAX_GRID_COLUMN_PX = 720;
const USE_MODEL_HINT = 'Apply this model and its settings as your default for future prompts';

interface PaneLayout {
  width: number;
  offset: number;
  widened: boolean;
}

/**
 * Measures the block's own column and, when asked, widens it to the chat pane around it (not the
 * viewport), centered on the pane, so side panels keep their space and the page never scrolls
 * sideways. Outside a chat pane, or when the pane is no wider than the column, it stays put.
 */
function usePaneLayout(anchorRef: React.RefObject<HTMLDivElement | null>, widen: boolean, maxWidth: number) {
  const [layout, setLayout] = useState<PaneLayout>({ width: 0, offset: 0, widened: false });

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const pane = widen ? anchor.closest<HTMLElement>(CHAT_PANE_SELECTOR) : null;
    const measure = () => {
      const column = anchor.getBoundingClientRect();
      let next: PaneLayout = { width: column.width, offset: 0, widened: false };
      if (pane) {
        const target = Math.floor(Math.min(pane.clientWidth - 2 * scaledPx(PANE_GUTTER_PX), maxWidth));
        if (target > column.width) {
          const paneLeft = pane.getBoundingClientRect().left + pane.clientLeft;
          const left = paneLeft + (pane.clientWidth - target) / 2;
          next = { width: target, offset: Math.round(left - column.left), widened: true };
        }
      }
      setLayout(prev =>
        prev.width === next.width && prev.offset === next.offset && prev.widened === next.widened ? prev : next
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(anchor);
    if (pane) observer.observe(pane);
    return () => observer.disconnect();
  }, [anchorRef, widen, maxWidth]);

  return layout;
}

export const ResearchModeResponseDisplay: React.FC<ResearchModeResponseDisplayProps> = ({
  quest,
  configurations,
  results,
  streamingResults: initialStreamingResults,
  getModelDisplayName,
  onExport,
  onSelectResponse,
  onDeselectResponse,
  selectedConfigId,
  onUseModel,
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>('tabs');
  const [syncScrolling, setSyncScrolling] = useState(true);
  const [showMetrics, setShowMetrics] = useState(false);
  const [streamingResults, setStreamingResults] = useState<Map<string, string>>(
    () => initialStreamingResults ?? new Map()
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [compare, setCompare] = useState<{ open: boolean; index: number; layout: CompareLayout }>({
    open: false,
    index: 0,
    layout: 'side',
  });
  const [pending, setPending] = useState<{ run: number; questId?: string; configId: string; deselect: boolean }>();
  const [inlineScroll] = useState(createScrollGroup);
  const selectionRun = useRef(0);
  const mountedRef = useRef(true);
  const anchorRef = useRef<HTMLDivElement>(null);
  const { handleCopyToClipboard } = useCopyToClipboard();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const handleResearchModeStream = (event: CustomEvent) => {
      const { questId, configurationId, streamedTexts } = event.detail;
      if (questId === quest.id && configurationId) {
        setStreamingResults(prev => {
          const next = new Map(prev);
          next.set(configurationId, (next.get(configurationId) || '') + (streamedTexts?.join('') || ''));
          return next;
        });
      }
    };
    window.addEventListener('research-mode-stream', handleResearchModeStream as EventListener);
    return () => window.removeEventListener('research-mode-stream', handleResearchModeStream as EventListener);
  }, [quest.id]);

  const entries = useMemo<ResultEntry[]>(() => {
    const list = results ?? [];
    const names = resolveResultNames(list, configurations, getModelDisplayName);
    return list.map((result, index) => ({
      ...names[index],
      index,
      configId: result.configurationId,
      result,
      status: resultStatus(result),
      text: result.response || streamingResults.get(result.configurationId) || '',
    }));
  }, [results, configurations, getModelDisplayName, streamingResults]);

  const count = entries.length;
  const active = wrapIndex(activeIndex, count);
  const pane = usePaneLayout(
    anchorRef,
    viewMode === 'grid' && count > 1,
    scaledPx(count * MAX_GRID_COLUMN_PX + (count - 1) * GRID_GAP_PX)
  );
  // gridColumnCount works in design px, and the columns grow with the text size. Nothing here
  // subscribes to that size: a live change re-measures only because the anchor is rem-sized (the
  // chat row's maxWidth and padding), so usePaneLayout's ResizeObserver fires. Keep them in rem.
  const columns = gridColumnCount(count, pane.width / scaledPx(1));
  const loadingConfigId = pending && pending.questId === quest.id ? pending.configId : undefined;
  const selectedEntry = entries.find(entry => entry.configId === selectedConfigId);

  const metrics = useMemo(() => {
    const totalInputTokens = entries.reduce((sum, e) => sum + finiteOrZero(e.result.completionInfo?.inputTokens), 0);
    const totalOutputTokens = entries.reduce((sum, e) => sum + finiteOrZero(e.result.completionInfo?.outputTokens), 0);
    const successCount = entries.filter(entry => entry.result.success).length;
    return {
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      successCount,
      errorCount: count - successCount,
      configurations: count,
    };
  }, [entries, count]);

  const copyEntry = (entry: ResultEntry) => {
    handleCopyToClipboard(entry.text || entry.result.error || '');
    toast.success('Response copied to clipboard');
  };

  const handleCopyAll = () => {
    const text = entries
      .map(entry => {
        const body = entry.status === 'stopped' ? `Error: ${entry.result.error || 'Unknown error'}` : entry.text;
        return `## ${entry.name}\n\n${body}`;
      })
      .join('\n\n---\n\n');
    handleCopyToClipboard(text);
    toast.success('All responses copied to clipboard');
  };

  const handleExport = () => {
    const exportData = {
      quest: { id: quest.id, prompt: quest.prompt, timestamp: quest.timestamp },
      configurations: entries.flatMap(({ config, name }) =>
        config ? [{ id: config.id, label: name, model: config.model, parameters: config.parameters }] : []
      ),
      results: entries.map(entry => ({
        configurationId: entry.configId,
        name: entry.name,
        model: entry.model,
        label: entry.result.label ?? entry.config?.label,
        parameters: entry.parameters,
        success: entry.result.success,
        response: entry.result.response,
        error: entry.result.error,
        metrics: entry.result.completionInfo,
      })),
      metrics,
      exportedAt: new Date().toISOString(),
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `research-mode-comparison-${quest.id}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    toast.success('Research Mode comparison exported successfully');
    onExport?.(results);
  };

  const toggleSelection = async (entry: ResultEntry) => {
    const response = entry.result.response;
    const deselect = selectedConfigId === entry.configId;
    if (loadingConfigId || !response || (deselect ? !onDeselectResponse : !onSelectResponse)) return;
    const run = ++selectionRun.current;
    setPending({ run, questId: quest.id, configId: entry.configId, deselect });
    try {
      if (deselect) await onDeselectResponse?.();
      else await onSelectResponse?.(entry.configId, response, { model: entry.model, label: entry.name });
    } catch (error) {
      console.error('Error during selection/deselection:', error);
    } finally {
      // Only the run that set the flag clears it, and never after this result stopped being shown.
      if (mountedRef.current) setPending(current => (current?.run === run ? undefined : current));
    }
  };

  // Compact buttons fit one row in a card at the minimum column width; tooltips keep the full wording.
  const renderActions = (entry: ResultEntry, compact: boolean) => {
    if (entry.status !== 'done' || !entry.result.response) return undefined;
    const modelConfig: ResearchModeConfiguration | undefined = entry.model
      ? {
          id: entry.configId,
          enabled: true,
          model: entry.model as ChatModelName,
          label: entry.result.label ?? entry.config?.label,
          parameters: entry.parameters ?? {},
        }
      : undefined;
    const useModel =
      onUseModel && modelConfig
        ? () => {
            onUseModel(modelConfig);
            toast.success(`Now using ${entry.name} as your default model`);
          }
        : undefined;
    if (!useModel && !onSelectResponse) return undefined;
    const selected = selectedConfigId === entry.configId;
    const loading = loadingConfigId === entry.configId;
    const selectLabel = selected ? 'Selected (click to deselect)' : 'Select for Conversation';
    const selectButton = onSelectResponse && (
      <Button
        size="sm"
        variant={selected ? 'solid' : 'outlined'}
        color={selected ? 'success' : 'primary'}
        startDecorator={selected ? <CheckCircleIcon /> : <UncheckedIcon />}
        aria-pressed={selected}
        data-testid="research-result-select-btn"
        onClick={() => toggleSelection(entry)}
        disabled={!!loadingConfigId}
        loading={loading}
      >
        {loading
          ? pending?.deselect
            ? 'Deselecting...'
            : 'Selecting...'
          : compact
            ? selected
              ? 'Selected'
              : 'Select'
            : selectLabel}
      </Button>
    );
    return (
      <>
        {useModel && (
          <Tooltip
            title={compact ? `Use This Model: ${USE_MODEL_HINT.toLowerCase()}` : USE_MODEL_HINT}
            describeChild={compact}
          >
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              startDecorator={<SettingsIcon />}
              data-testid="research-result-use-model-btn"
              onClick={useModel}
            >
              {compact ? 'Use model' : 'Use This Model'}
            </Button>
          </Tooltip>
        )}
        {selectButton && compact ? (
          <Tooltip title={selectLabel} describeChild>
            {selectButton}
          </Tooltip>
        ) : (
          selectButton
        )}
      </>
    );
  };

  const openCompare = (index: number, layout: CompareLayout) => setCompare({ open: true, index, layout });

  const renderCard = (
    entry: ResultEntry,
    variant: ResultCardVariant,
    scroll?: { group: ScrollGroup; sync: boolean }
  ) => (
    <ResearchResultCard
      key={entry.configId}
      entry={entry}
      quest={quest}
      variant={variant}
      onCopy={() => copyEntry(entry)}
      onExpand={variant === 'column' || variant === 'single' ? undefined : () => openCompare(entry.index, 'single')}
      actions={renderActions(entry, variant === 'grid' || variant === 'column')}
      scrollGroup={scroll?.group}
      syncScroll={scroll?.sync}
    />
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (viewMode !== 'tabs' || count < 2) return;
    // The full-screen view is portaled but still bubbles here through React; the tab strip
    // moves its own selection.
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || target.closest('[role="tablist"]')) return;
    const step = arrowStep(event);
    if (!step) return;
    event.preventDefault();
    const next = wrapIndex(active + step, count);
    setActiveIndex(next);
    // The focused card is replaced by the next result's, so focus moves to that result's tab.
    anchorRef.current?.querySelector<HTMLElement>(`[role="tab"][data-index="${next}"]`)?.focus();
  };

  const viewButton = (mode: ViewMode, text: string, icon: React.ReactNode) => (
    <Button value={mode} startDecorator={icon} data-testid={`research-results-view-${mode}-btn`}>
      {text}
    </Button>
  );

  const activeEntry = entries[active];

  return (
    <Box ref={anchorRef} data-testid="research-results" sx={{ width: '100%', minWidth: 0 }}>
      <Box
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-testid="research-results-block"
        data-widened={pane.widened ? 'true' : undefined}
        style={pane.widened ? { width: `${pane.width}px`, marginLeft: `${pane.offset}px` } : undefined}
        sx={{ outline: 'none' }}
      >
        <Sheet variant="soft" sx={{ p: 1.5, mb: 1.5, borderRadius: 'md' }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" useFlexGap flexWrap="wrap" gap={1}>
            <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" gap={1.5}>
              <Typography level="title-md" startDecorator={<ScienceIcon />}>
                Research Mode Results ({count} configuration{count === 1 ? '' : 's'})
              </Typography>
              <ToggleButtonGroup
                size="sm"
                value={viewMode}
                onChange={(_, value) => value && setViewMode(value as ViewMode)}
                aria-label="View"
                data-testid="research-results-view-toggle"
              >
                {viewButton('tabs', 'Tabs', <TabsIcon fontSize="small" />)}
                {viewButton('grid', 'Grid', <GridIcon fontSize="small" />)}
                {viewButton('accordion', 'Accordion', <AccordionIcon fontSize="small" />)}
              </ToggleButtonGroup>
            </Stack>

            <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" gap={1}>
              {viewMode === 'grid' && count > 1 && (
                <Tooltip title={syncScrolling ? 'Disable synchronized scrolling' : 'Enable synchronized scrolling'}>
                  <IconButton
                    size="sm"
                    variant={syncScrolling ? 'solid' : 'outlined'}
                    color={syncScrolling ? 'primary' : 'neutral'}
                    aria-label="Synchronized scrolling"
                    aria-pressed={syncScrolling}
                    data-testid="research-results-sync-btn"
                    onClick={() => setSyncScrolling(!syncScrolling)}
                  >
                    {syncScrolling ? <SyncIcon fontSize="small" /> : <SyncDisabledIcon fontSize="small" />}
                  </IconButton>
                </Tooltip>
              )}
              <Tooltip title="Show metrics">
                <IconButton
                  size="sm"
                  variant={showMetrics ? 'solid' : 'outlined'}
                  aria-label="Show metrics"
                  aria-pressed={showMetrics}
                  data-testid="research-results-metrics-btn"
                  onClick={() => setShowMetrics(!showMetrics)}
                >
                  <MetricsIcon fontSize="small" />
                </IconButton>
              </Tooltip>
              <Button
                size="sm"
                variant="outlined"
                startDecorator={<FullscreenIcon />}
                data-testid="research-results-fullscreen-btn"
                disabled={count === 0}
                onClick={() => openCompare(viewMode === 'tabs' ? active : 0, 'side')}
              >
                Full screen
              </Button>
              <Button
                size="sm"
                startDecorator={<CopyIcon />}
                data-testid="research-results-copy-all-btn"
                onClick={handleCopyAll}
              >
                Copy All
              </Button>
              <Button
                size="sm"
                startDecorator={<ExportIcon />}
                data-testid="research-results-export-btn"
                onClick={handleExport}
              >
                Export
              </Button>
            </Stack>
          </Stack>

          {selectedEntry && (
            <Box
              data-testid="research-results-selection-banner"
              sx={{
                mt: 1.5,
                p: 1.5,
                borderRadius: 'sm',
                backgroundColor: 'success.softBg',
                border: '1px solid',
                borderColor: 'success.300',
              }}
            >
              <Stack direction="row" alignItems="center" spacing={1}>
                <CheckCircleIcon color="success" />
                <Typography level="body-sm" color="success">
                  {selectedEntry.name} selected. This response will be used to continue the conversation.
                </Typography>
              </Stack>
            </Box>
          )}

          {showMetrics && (
            <Box
              data-testid="research-results-metrics"
              sx={{ mt: 1.5, pt: 1.5, borderTop: '1px solid', borderColor: 'divider' }}
            >
              <Grid container spacing={2}>
                <Grid xs={6} sm={3}>
                  <Typography level="body-xs" sx={{ opacity: 0.7 }}>
                    Total Tokens
                  </Typography>
                  <Typography level="title-sm">{metrics.totalTokens.toLocaleString()}</Typography>
                </Grid>
                <Grid xs={6} sm={3}>
                  <Typography level="body-xs" sx={{ opacity: 0.7 }}>
                    Success Rate
                  </Typography>
                  <Typography level="title-sm">
                    {metrics.configurations > 0
                      ? `${Math.round((metrics.successCount / metrics.configurations) * 100)}%`
                      : '0%'}
                  </Typography>
                </Grid>
                <Grid xs={6} sm={3}>
                  <Typography level="body-xs" sx={{ opacity: 0.7 }}>
                    Input Tokens
                  </Typography>
                  <Typography level="title-sm">{metrics.totalInputTokens.toLocaleString()}</Typography>
                </Grid>
                <Grid xs={6} sm={3}>
                  <Typography level="body-xs" sx={{ opacity: 0.7 }}>
                    Output Tokens
                  </Typography>
                  <Typography level="title-sm">{metrics.totalOutputTokens.toLocaleString()}</Typography>
                </Grid>
              </Grid>
            </Box>
          )}
        </Sheet>

        {viewMode === 'tabs' && activeEntry && (
          <Box data-testid="research-results-focus">
            <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1.5 }}>
              <Tabs
                value={active}
                onChange={(_, value) => typeof value === 'number' && setActiveIndex(value)}
                selectionFollowsFocus
                sx={{ flex: 1, minWidth: 0, bgcolor: 'transparent' }}
              >
                <TabList sx={{ overflowX: 'auto', flexWrap: 'nowrap', scrollbarWidth: 'thin' }}>
                  {entries.map(entry => {
                    const tokens = formatTokens(entry.result.completionInfo?.outputTokens);
                    return (
                      <Tab
                        key={entry.configId}
                        value={entry.index}
                        data-testid="research-results-tab"
                        data-index={entry.index}
                        sx={{ flex: 'none', gap: 1, maxWidth: 320 }}
                      >
                        <ResultStatusDot status={entry.status} />
                        <ResultName entry={entry} inline />
                        {tokens && (
                          <Typography level="body-xs" textColor="text.tertiary" sx={{ flex: 'none' }}>
                            {tokens}
                          </Typography>
                        )}
                      </Tab>
                    );
                  })}
                </TabList>
              </Tabs>
              <IconButton
                size="sm"
                variant="outlined"
                aria-label="Previous result"
                data-testid="research-results-prev-btn"
                disabled={count < 2}
                onClick={() => setActiveIndex(wrapIndex(active - 1, count))}
              >
                <ChevronLeftIcon />
              </IconButton>
              <Typography level="body-sm" data-testid="research-results-counter" sx={{ flex: 'none' }}>
                {active + 1} / {count}
              </Typography>
              <IconButton
                size="sm"
                variant="outlined"
                aria-label="Next result"
                data-testid="research-results-next-btn"
                disabled={count < 2}
                onClick={() => setActiveIndex(wrapIndex(active + 1, count))}
              >
                <ChevronRightIcon />
              </IconButton>
            </Stack>
            {renderCard(activeEntry, 'focus')}
          </Box>
        )}

        {viewMode === 'grid' && (
          <Box
            data-testid="research-results-grid"
            data-columns={columns}
            sx={{
              display: 'grid',
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              gap: `${GRID_GAP_PX}px`,
            }}
          >
            {entries.map(entry => renderCard(entry, 'grid', { group: inlineScroll, sync: syncScrolling }))}
          </Box>
        )}

        {viewMode === 'accordion' && (
          <AccordionGroup data-testid="research-results-accordion" variant="outlined" sx={{ borderRadius: 'md' }}>
            {entries.map(entry => {
              const tokens = formatTokens(entry.result.completionInfo?.outputTokens);
              return (
                <Accordion key={entry.configId} defaultExpanded={entry.index === 0}>
                  <AccordionSummary>
                    <Stack direction="row" alignItems="center" spacing={1.5} sx={{ minWidth: 0 }}>
                      <ResultName entry={entry} />
                      <ResultStatusChip status={entry.status} />
                      {tokens && (
                        <Typography level="body-xs" textColor="text.tertiary">
                          {tokens}
                        </Typography>
                      )}
                    </Stack>
                  </AccordionSummary>
                  <AccordionDetails>{renderCard(entry, 'accordion')}</AccordionDetails>
                </Accordion>
              );
            })}
          </AccordionGroup>
        )}
        <ComparisonTurnActions quest={quest} />
      </Box>

      <ResearchCompareModal
        open={compare.open}
        entries={entries}
        index={compare.index}
        layout={compare.layout}
        syncScrolling={syncScrolling}
        onClose={() => setCompare(prev => ({ ...prev, open: false }))}
        onIndexChange={index => setCompare(prev => ({ ...prev, index }))}
        onLayoutChange={layout => setCompare(prev => ({ ...prev, layout }))}
        onSyncScrollingChange={setSyncScrolling}
        renderCard={renderCard}
      />
    </Box>
  );
};

export default ResearchModeResponseDisplay;
