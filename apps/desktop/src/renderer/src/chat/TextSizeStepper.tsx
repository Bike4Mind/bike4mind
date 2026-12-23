import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Tooltip from '@mui/joy/Tooltip';
import { DEFAULT_TEXT_SIZE, stepTextSize, type TextSize } from '@bike4mind/common';
import { MinusIcon, PlusIcon } from './icons';

const NO_HOVER_SX = { '&[aria-disabled="true"]:hover': { bgcolor: 'transparent' } } as const;
const UNAVAILABLE_SX = { '&[aria-disabled="true"]': { opacity: 0.4, cursor: 'default' }, ...NO_HOVER_SX } as const;
const PILL_BUTTON_SX = { borderRadius: '999px', minHeight: '2rem', minWidth: '2rem' } as const;

/** Smaller / current percentage (click to reset) / larger, in one outlined pill. */
export function TextSizeStepper({
  size,
  onChange,
  testId,
}: {
  size: TextSize;
  onChange: (size: TextSize) => void;
  testId: string;
}) {
  const smaller = stepTextSize(size, 'smaller');
  const larger = stepTextSize(size, 'larger');
  const reset = size === DEFAULT_TEXT_SIZE ? null : DEFAULT_TEXT_SIZE;

  // aria-disabled, not disabled: a button that disables itself on click would drop keyboard focus.
  const buttonProps = (target: TextSize | null) => ({
    size: 'sm' as const,
    variant: 'plain' as const,
    color: 'neutral' as const,
    'aria-disabled': target === null,
    onClick: () => {
      if (target !== null) onChange(target);
    },
  });

  return (
    <Box
      role="group"
      aria-label="Text size"
      data-testid={`${testId}-group`}
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.25,
        p: '2px',
        border: '1px solid',
        borderColor: 'neutral.outlinedBorder',
        borderRadius: '999px',
      }}
    >
      <IconButton
        {...buttonProps(smaller)}
        aria-label="Smaller text"
        data-testid={`${testId}-smaller-btn`}
        sx={[PILL_BUTTON_SX, UNAVAILABLE_SX]}
      >
        <MinusIcon />
      </IconButton>
      <Tooltip title={reset === null ? '' : 'Reset to 100%'} disableInteractive>
        <Button
          {...buttonProps(reset)}
          aria-label={reset === null ? `${size}%` : `${size}%, Reset to 100%`}
          data-testid={`${testId}-reset-btn`}
          sx={[
            PILL_BUTTON_SX,
            {
              // As wide as a three-digit percentage, so 90% does not shrink the pill.
              minWidth: '3.5rem',
              px: 0.5,
              fontWeight: 400,
              fontVariantNumeric: 'tabular-nums',
              '&[aria-disabled="true"]': { cursor: 'default' },
            },
            NO_HOVER_SX,
          ]}
        >
          {size}%
        </Button>
      </Tooltip>
      <IconButton
        {...buttonProps(larger)}
        aria-label="Larger text"
        data-testid={`${testId}-larger-btn`}
        sx={[PILL_BUTTON_SX, UNAVAILABLE_SX]}
      >
        <PlusIcon />
      </IconButton>
    </Box>
  );
}
