import React, { useRef, useState } from 'react';
import { Box, Button, IconButton, Modal, ModalDialog, Stack, ToggleButtonGroup, Tooltip, Typography } from '@mui/joy';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseIcon from '@mui/icons-material/Close';
import CropSquareIcon from '@mui/icons-material/CropSquare';
import ScienceIcon from '@mui/icons-material/Science';
import SyncIcon from '@mui/icons-material/Sync';
import SyncDisabledIcon from '@mui/icons-material/SyncDisabled';
import ViewColumnIcon from '@mui/icons-material/ViewColumn';
import { ResultName, ResultStatusDot, type ResultCardVariant } from './ResearchResultCard';
import {
  MIN_GRID_COLUMN_PX,
  arrowStep,
  createScrollGroup,
  formatTokens,
  plainKey,
  wrapIndex,
  type ResultEntry,
  type ScrollGroup,
} from './researchModeResults';

export type CompareLayout = 'side' | 'single';

interface ResearchCompareModalProps {
  open: boolean;
  entries: ResultEntry[];
  index: number;
  layout: CompareLayout;
  syncScrolling: boolean;
  onClose: () => void;
  onIndexChange: (index: number) => void;
  onLayoutChange: (layout: CompareLayout) => void;
  onSyncScrollingChange: (sync: boolean) => void;
  renderCard: (
    entry: ResultEntry,
    variant: Extract<ResultCardVariant, 'column' | 'single'>,
    scroll?: { group: ScrollGroup; sync: boolean }
  ) => React.ReactNode;
}

/** Full-screen comparison: every result side by side, or one at a time at reading width. */
export const ResearchCompareModal: React.FC<ResearchCompareModalProps> = ({
  open,
  entries,
  index,
  layout,
  syncScrolling,
  onClose,
  onIndexChange,
  onLayoutChange,
  onSyncScrollingChange,
  renderCard,
}) => {
  const [scrollGroup] = useState(createScrollGroup);
  const columnsRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  const count = entries.length;
  const active = wrapIndex(index, count);
  const current = entries[active];

  const jump = (target: number, fromKeyboard = false) => {
    const next = wrapIndex(target, count);
    onIndexChange(next);
    if (layout === 'side') {
      columnsRef.current
        ?.querySelector(`[data-column-index="${next}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
    // The chips are a roving tab stop, and the single view replaces the focused card.
    if (fromKeyboard) chipsRef.current?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (count < 1) return;
    const step = arrowStep(event);
    if (step) {
      event.preventDefault();
      jump(active + step, true);
      return;
    }
    const key = plainKey(event);
    if (key && /^[1-9]$/.test(key) && Number(key) <= count) {
      event.preventDefault();
      jump(Number(key) - 1, true);
    }
  };

  return (
    <Modal open={open} onClose={onClose}>
      <ModalDialog
        layout="fullscreen"
        aria-labelledby="research-compare-title"
        data-testid="research-compare-modal"
        onKeyDown={handleKeyDown}
        sx={{ p: 0, gap: 0, display: 'flex', flexDirection: 'column' }}
      >
        <Stack
          direction="row"
          alignItems="center"
          useFlexGap
          flexWrap="wrap"
          gap={1.5}
          sx={{ px: 2, py: 1, borderBottom: '1px solid', borderColor: 'divider', flex: 'none' }}
        >
          <Typography id="research-compare-title" level="title-md" startDecorator={<ScienceIcon />}>
            Compare results
          </Typography>
          <Stack
            ref={chipsRef}
            direction="row"
            gap={0.75}
            sx={{ flex: 1, minWidth: 0, overflowX: 'auto', py: 0.5 }}
            data-testid="research-compare-chips"
          >
            {entries.map(entry => {
              const selected = entry.index === active;
              const tokens = formatTokens(entry.result.completionInfo?.outputTokens);
              return (
                <Button
                  key={entry.configId}
                  size="sm"
                  variant={selected ? 'soft' : 'plain'}
                  color={selected ? 'primary' : 'neutral'}
                  aria-pressed={selected}
                  tabIndex={selected ? 0 : -1}
                  data-testid="research-compare-chip"
                  data-index={entry.index}
                  onClick={() => jump(entry.index)}
                  startDecorator={<ResultStatusDot status={entry.status} />}
                  sx={{ flex: 'none', maxWidth: 280, justifyContent: 'flex-start', gap: 1 }}
                >
                  <ResultName entry={entry} inline />
                  {tokens && (
                    <Typography level="body-xs" textColor="inherit" sx={{ opacity: 0.8, flex: 'none' }}>
                      {tokens}
                    </Typography>
                  )}
                </Button>
              );
            })}
          </Stack>
          <Typography level="body-sm" data-testid="research-compare-counter" sx={{ flex: 'none' }}>
            {count ? `${active + 1} / ${count}` : '0 / 0'}
          </Typography>
          <ToggleButtonGroup
            size="sm"
            value={layout}
            onChange={(_, value) => value && onLayoutChange(value as CompareLayout)}
            aria-label="Layout"
          >
            <Button value="side" startDecorator={<ViewColumnIcon />} data-testid="research-compare-layout-side-btn">
              Side by side
            </Button>
            <Button value="single" startDecorator={<CropSquareIcon />} data-testid="research-compare-layout-single-btn">
              Single
            </Button>
          </ToggleButtonGroup>
          {layout === 'side' && count > 1 && (
            <Tooltip title={syncScrolling ? 'Disable synchronized scrolling' : 'Enable synchronized scrolling'}>
              <IconButton
                size="sm"
                variant={syncScrolling ? 'solid' : 'outlined'}
                color={syncScrolling ? 'primary' : 'neutral'}
                aria-label="Synchronized scrolling"
                aria-pressed={syncScrolling}
                data-testid="research-compare-sync-btn"
                onClick={() => onSyncScrollingChange(!syncScrolling)}
              >
                {syncScrolling ? <SyncIcon fontSize="small" /> : <SyncDisabledIcon fontSize="small" />}
              </IconButton>
            </Tooltip>
          )}
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Close"
            data-testid="research-compare-close-btn"
            onClick={onClose}
          >
            <CloseIcon />
          </IconButton>
        </Stack>

        {layout === 'side' ? (
          <Box
            ref={columnsRef}
            data-testid="research-compare-columns"
            sx={{ flex: 1, minHeight: 0, display: 'flex', gap: 2, p: 2, overflowX: 'auto' }}
          >
            {entries.map(entry => (
              <Box
                key={entry.configId}
                data-column-index={entry.index}
                sx={{
                  flex: `1 0 ${MIN_GRID_COLUMN_PX}px`,
                  minWidth: MIN_GRID_COLUMN_PX,
                  ...(count === 1 && { maxWidth: 1160, mx: 'auto' }),
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: 0,
                  borderRadius: 'md',
                  ...(entry.index === active &&
                    count > 1 && { outline: '2px solid', outlineColor: 'primary.outlinedBorder' }),
                }}
              >
                {renderCard(entry, 'column', { group: scrollGroup, sync: syncScrolling })}
              </Box>
            ))}
          </Box>
        ) : (
          current && (
            <Box
              data-testid="research-compare-single"
              sx={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', gap: 1, px: 1 }}
            >
              <IconButton
                size="lg"
                variant="soft"
                aria-label="Previous result"
                data-testid="research-compare-prev-btn"
                disabled={count < 2}
                onClick={() => jump(active - 1)}
              >
                <ChevronLeftIcon />
              </IconButton>
              <Box key={current.configId} sx={{ flex: 1, minWidth: 0, alignSelf: 'stretch', overflowY: 'auto' }}>
                <Box sx={{ maxWidth: 1160, mx: 'auto', py: 2 }}>{renderCard(current, 'single')}</Box>
              </Box>
              <IconButton
                size="lg"
                variant="soft"
                aria-label="Next result"
                data-testid="research-compare-next-btn"
                disabled={count < 2}
                onClick={() => jump(active + 1)}
              >
                <ChevronRightIcon />
              </IconButton>
            </Box>
          )
        )}
      </ModalDialog>
    </Modal>
  );
};

export default ResearchCompareModal;
