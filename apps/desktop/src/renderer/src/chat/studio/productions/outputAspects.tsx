import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Tooltip from '@mui/joy/Tooltip';
import type { StudioOutputAspectRatio } from '@bike4mind/common';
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
