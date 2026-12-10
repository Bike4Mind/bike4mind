import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Tooltip from '@mui/joy/Tooltip';
import type { StudioOutputAspectRatio, StudioTimelineOutput } from '@bike4mind/common';
import { studioColor } from '../design/studioTokens';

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

const GLYPH_PX = 18;

/** An outlined rectangle at the ratio's shape, scaled into a fixed square so the shapes compare at a glance. */
export function AspectGlyph({ ratio }: { ratio: StudioOutputAspectRatio }) {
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
        width: `${GLYPH_PX}px`,
        height: `${GLYPH_PX}px`,
      }}
    >
      <Box
        component="span"
        data-testid={`aspect-glyph-${aspectTestId(ratio)}`}
        data-width={Math.round(w * scale)}
        data-height={Math.round(h * scale)}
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
}

/** Glyph, name and ratio for a size that is listed rather than toggled; `detail` follows the ratio. */
export function AspectLabel({
  ratio,
  detail,
  named = true,
}: {
  ratio: StudioOutputAspectRatio;
  detail?: string;
  named?: boolean;
}) {
  return (
    <Box
      component="span"
      sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, whiteSpace: 'nowrap' }}
    >
      <AspectGlyph ratio={ratio} />
      {named && <span>{OUTPUT_ASPECT_INFO[ratio].name}</span>}
      <Box
        component="span"
        sx={
          named
            ? { opacity: 0.7, fontSize: '0.85em', fontVariantNumeric: 'tabular-nums' }
            : { fontVariantNumeric: 'tabular-nums' }
        }
      >
        {detail ? `${ratio} ${detail}` : ratio}
      </Box>
    </Box>
  );
}

/** A multi-select size chip, glyph and ratio; the full name and pixel size are in its label and tooltip. */
export function SizeChip({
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
}) {
  return (
    <Tooltip title={tooltip} size="sm" describeChild>
      <Box component="span" sx={{ display: 'inline-flex' }}>
        <Button
          size="sm"
          variant={selected ? 'soft' : 'outlined'}
          color={selected ? 'primary' : 'neutral'}
          aria-pressed={selected}
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          data-testid={testId}
          sx={{
            minHeight: 30,
            px: 1,
            border: '1px solid',
            borderColor: selected ? studioColor('accent') : studioColor('hairline'),
            color: selected ? studioColor('accent') : studioColor('text-secondary'),
          }}
        >
          <AspectLabel ratio={ratio} named={false} />
        </Button>
      </Box>
    </Tooltip>
  );
}

/** The preview's corner tag: the size shown, and a click steps to the next selected size. */
export function PreviewSizeTag({
  outputs,
  outputId,
  onChange,
}: {
  outputs: readonly StudioTimelineOutput[];
  outputId: string;
  onChange: (outputId: string) => void;
}) {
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
      }}
    >
      Previewing {current.aspectRatio}
    </Button>
  );
}

/** An icon-only size toggle; the name, ratio and platforms are in its aria-label and tooltip. */
export function AspectButton({
  ratio,
  selected,
  onClick,
  testId,
  disabled,
}: {
  ratio: StudioOutputAspectRatio;
  selected: boolean;
  onClick: () => void;
  testId: string;
  disabled?: boolean;
}) {
  return (
    <Tooltip title={aspectTooltip(ratio)} size="sm" describeChild>
      {/* A disabled button gets no pointer events, so the wrapper carries the hover. */}
      <Box component="span" sx={{ display: 'inline-flex' }}>
        <Button
          size="sm"
          variant={selected ? 'soft' : 'plain'}
          color={selected ? 'primary' : 'neutral'}
          aria-pressed={selected}
          aria-label={aspectText(ratio)}
          disabled={disabled}
          onClick={onClick}
          data-testid={testId}
          sx={{
            minWidth: 32,
            minHeight: 32,
            px: 0.75,
            border: '1.5px solid',
            borderColor: selected ? studioColor('accent') : studioColor('hairline'),
            color: selected ? studioColor('accent') : studioColor('text-muted'),
          }}
        >
          <AspectGlyph ratio={ratio} />
        </Button>
      </Box>
    </Tooltip>
  );
}
