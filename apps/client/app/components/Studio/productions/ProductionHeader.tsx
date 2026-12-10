import { useState, type ReactNode } from 'react';
import { IconButton, Input, Stack, Tooltip, Typography } from '@mui/joy';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import { Link } from '@tanstack/react-router';
import { toast } from 'sonner';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  STUDIO_OUTPUT_ASPECT_RATIOS,
  STUDIO_OUTPUT_DEFAULT_SIZES,
  type StudioCompositionTemplate,
  type StudioTimelineOutput,
  type StudioOutputAspectRatio,
} from '@bike4mind/common';
import { compositionErrorMessage, useUpdateStudioComposition } from '@client/app/hooks/data/studioCompositions';
import ProductionSaveStatusText, { type ProductionSaveStatus } from './FieldSaveStatus';
import { SIZE_CHIP_HEIGHT, SizeChip, aspectTestId, aspectText, aspectTooltip } from './outputAspects';
import { useReportDirty } from './useFieldAutosave';

const HEADER_CONTROL_HEIGHT = SIZE_CHIP_HEIGHT;

export const formatSeconds = (ms: number) => `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;

/** The production's name, saved when the field loses focus or on Enter. */
const TitleField = ({
  compositionId,
  initialTitle,
  disabled,
}: {
  compositionId: string;
  initialTitle: string;
  disabled: boolean;
}) => {
  const [title, setTitle] = useState(initialTitle);
  const [savedTitle, setSavedTitle] = useState(initialTitle);
  const update = useUpdateStudioComposition(compositionId);
  // An empty title resets on blur, so only a real new title counts as an unsaved edit.
  useReportDirty('title', title.trim() !== savedTitle.trim() && title.trim() !== '');

  const commit = () => {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      setTitle(savedTitle);
      return;
    }
    if (trimmed === savedTitle) return;
    update.mutate(
      { title: trimmed },
      {
        onSuccess: composition => setSavedTitle(composition.title),
        onError: error => toast.error(compositionErrorMessage(error)),
      }
    );
  };

  return (
    <Input
      size="sm"
      disabled={disabled}
      value={title}
      onChange={event => setTitle(event.target.value)}
      onBlur={commit}
      onKeyDown={event => {
        if (event.key === 'Enter') event.currentTarget.querySelector('input')?.blur();
        if (event.key === 'Escape') setTitle(savedTitle);
      }}
      sx={{ flex: 1, minWidth: 120, minHeight: HEADER_CONTROL_HEIGHT, fontWeight: 600 }}
      slotProps={{
        input: {
          maxLength: STUDIO_COMPOSITION_LIMITS.titleMaxLength,
          'aria-label': 'Production title',
          'data-testid': 'production-title-input',
        },
      }}
    />
  );
};

type ProductionHeaderProps = {
  compositionId: string;
  title: string;
  template: StudioCompositionTemplate;
  durationMs: number;
  outputs: readonly StudioTimelineOutput[];
  status: ProductionSaveStatus;
  /** An AI run is editing the production: the title and sizes cannot change. */
  locked: boolean;
  onToggleOutput: (ratio: StudioOutputAspectRatio) => void;
  /** The Direct entry point, placed after the size chips. */
  direct: ReactNode;
};

/**
 * One row, centred: back, title, a muted template and length, the merged save status, then the output-size chips
 * (the only size setting) and Direct. On a narrow page the chips and Direct wrap together onto a second line.
 */
const ProductionHeader = ({
  compositionId,
  title,
  template,
  durationMs,
  outputs,
  status,
  locked,
  onToggleOutput,
  direct,
}: ProductionHeaderProps) => (
  <Stack
    direction="row"
    alignItems="center"
    columnGap={1.5}
    rowGap={1}
    useFlexGap
    flexWrap="wrap"
    data-testid="production-header"
  >
    <Stack direction="row" alignItems="center" columnGap={1} useFlexGap sx={{ flex: '1 1 360px', minWidth: 0 }}>
      <Tooltip title="All productions" size="sm">
        <IconButton
          component={Link}
          to="/studio/productions"
          size="sm"
          variant="plain"
          color="neutral"
          aria-label="Back to all productions"
          sx={{ minHeight: HEADER_CONTROL_HEIGHT, minWidth: HEADER_CONTROL_HEIGHT, flexShrink: 0 }}
          data-testid="production-back-link"
        >
          <ArrowBackRoundedIcon fontSize="small" />
        </IconButton>
      </Tooltip>
      <TitleField compositionId={compositionId} initialTitle={title} disabled={locked} />
      <Typography level="body-xs" noWrap textColor="text.tertiary" sx={{ flexShrink: 0 }} data-testid="production-meta">
        {STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[template]?.label ?? template}, {formatSeconds(durationMs)}
      </Typography>
      <ProductionSaveStatusText status={status} />
    </Stack>
    <Stack direction="row" alignItems="center" columnGap={1.5} useFlexGap sx={{ flexShrink: 0, ml: 'auto' }}>
      <Stack
        direction="row"
        spacing={0.75}
        role="group"
        aria-label="Output sizes"
        data-testid="production-output-sizes"
      >
        {STUDIO_OUTPUT_ASPECT_RATIOS.map(ratio => {
          const size = outputs.find(output => output.aspectRatio === ratio) ?? STUDIO_OUTPUT_DEFAULT_SIZES[ratio];
          const pixels = `(${size.width}x${size.height})`;
          return (
            <SizeChip
              key={ratio}
              ratio={ratio}
              selected={outputs.some(output => output.aspectRatio === ratio)}
              label={`${aspectText(ratio)} ${pixels}`}
              tooltip={`${aspectTooltip(ratio)} ${pixels}`}
              disabled={locked}
              onClick={() => onToggleOutput(ratio)}
              testId={`production-output-toggle-${aspectTestId(ratio)}`}
            />
          );
        })}
      </Stack>
      {direct}
    </Stack>
  </Stack>
);

export default ProductionHeader;
