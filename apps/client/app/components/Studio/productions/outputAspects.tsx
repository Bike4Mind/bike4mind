import { Box, Button, Tooltip } from '@mui/joy';
import type { StudioOutputAspectRatio, StudioTimelineOutput } from '@bike4mind/common';
import { STUDIO_FOCUS_VISIBLE, studioColor } from '../design/studioTokens';

type AspectInfo = { name: string; uses: string };

/** The plain-language name and typical platforms for each output ratio, shown wherever a ratio is. */
export const OUTPUT_ASPECT_INFO: Record<StudioOutputAspectRatio, AspectInfo> = {
  '16:9': { name: 'Landscape', uses: 'YouTube, TV' },
  '9:16': { name: 'Vertical', uses: 'Reels, TikTok, Shorts' },
  '1:1': { name: 'Square', uses: 'Feed posts' },
  '4:5': { name: 'Portrait', uses: 'Instagram feed' },
};

export const aspectTestId = (ratio: StudioOutputAspectRatio) => ratio.replace(':', 'x');

export const aspectText = (ratio: StudioOutputAspectRatio) => `${OUTPUT_ASPECT_INFO[ratio].name} ${ratio}`;

export const aspectTooltip = (ratio: StudioOutputAspectRatio) =>
  `${aspectText(ratio)} - ${OUTPUT_ASPECT_INFO[ratio].uses}`;

const GLYPH_PX = 16;

/** An outlined rectangle at the ratio's shape, scaled into a fixed square so the shapes compare at a glance. */
export const AspectGlyph = ({ ratio }: { ratio: StudioOutputAspectRatio }) => {
  const [w, h] = ratio.split(':').map(Number);
  const scale = GLYPH_PX / Math.max(w, h);
  return (
    <Box
      component="span"
      aria-hidden
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        width: GLYPH_PX,
        height: GLYPH_PX,
      }}
    >
      <Box
        component="span"
        data-testid={`aspect-glyph-${aspectTestId(ratio)}`}
        sx={{
          display: 'block',
          width: `${w * scale}px`,
          height: `${h * scale}px`,
          border: '1.5px solid currentColor',
          borderRadius: '2px',
          boxSizing: 'border-box',
        }}
      />
    </Box>
  );
};

export const SIZE_CHIP_HEIGHT = 32;

/** A multi-select size chip: glyph and ratio, with the full name and pixel size in its label and tooltip. */
export const SizeChip = ({
  ratio,
  selected,
  label,
  tooltip,
  onClick,
  testId,
  disabled,
}: {
  ratio: StudioOutputAspectRatio;
  selected: boolean;
  label: string;
  tooltip: string;
  onClick: () => void;
  testId: string;
  disabled?: boolean;
}) => (
  <Tooltip title={tooltip} size="sm" describeChild>
    {/* A disabled button gets no pointer events, so the wrapper carries the hover. */}
    <Box component="span" sx={{ display: 'inline-flex' }}>
      <Button
        size="sm"
        variant={selected ? 'soft' : 'outlined'}
        color={selected ? 'primary' : 'neutral'}
        aria-pressed={selected}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        startDecorator={<AspectGlyph ratio={ratio} />}
        data-testid={testId}
        sx={{
          minHeight: SIZE_CHIP_HEIGHT,
          px: 1,
          gap: 0.25,
          fontVariantNumeric: 'tabular-nums',
          '&:focus-visible': STUDIO_FOCUS_VISIBLE,
        }}
      >
        {ratio}
      </Button>
    </Box>
  </Tooltip>
);

/** The preview's corner tag: the size shown; a click steps to the next selected size. */
export const PreviewSizeTag = ({
  outputs,
  outputId,
  onChange,
}: {
  outputs: readonly StudioTimelineOutput[];
  outputId: string;
  onChange: (outputId: string) => void;
}) => {
  const index = Math.max(
    0,
    outputs.findIndex(output => output.id === outputId)
  );
  const current = outputs[index];
  if (!current) return null;
  const next = outputs[(index + 1) % outputs.length];
  const cycles = outputs.length > 1;
  return (
    <Button
      size="sm"
      variant="solid"
      color="neutral"
      aria-label={
        cycles
          ? `Previewing ${aspectText(current.aspectRatio)}. Show ${aspectText(next.aspectRatio)}`
          : `Previewing ${aspectText(current.aspectRatio)}`
      }
      onClick={() => cycles && onChange(next.id)}
      startDecorator={<AspectGlyph ratio={current.aspectRatio} />}
      data-testid="production-preview-size-tag"
      data-aspect={current.aspectRatio}
      sx={{
        position: 'absolute',
        top: 8,
        right: 8,
        zIndex: 2,
        minHeight: 26,
        px: 1,
        fontSize: '12px',
        bgcolor: 'rgba(0, 0, 0, 0.6)',
        color: '#fff',
        cursor: cycles ? 'pointer' : 'default',
        '&:hover': { bgcolor: 'rgba(0, 0, 0, 0.75)' },
        '&:focus-visible': { outline: `2px solid ${studioColor('focus-ring')}`, outlineOffset: '2px' },
      }}
    >
      Previewing {current.aspectRatio}
    </Button>
  );
};
