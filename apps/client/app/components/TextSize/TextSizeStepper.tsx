import { Button, IconButton, Tooltip } from '@mui/joy';
import RemoveIcon from '@mui/icons-material/RemoveOutlined';
import AddIcon from '@mui/icons-material/AddOutlined';
import { DEFAULT_TEXT_SIZE, stepTextSize, type TextSize } from '@bike4mind/common';
import { useTranslation } from 'react-i18next';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { MenuPill, menuPillButtonSx } from '@client/app/components/layouts/Notebook/Sidenav/MenuControlRow';

type TextSizeStepperProps = {
  testId: string;
  /** Inside a `role="menu"` with roving focus, the buttons are menu items and stay out of the Tab order. */
  inMenu?: boolean;
  /** Smaller buttons, for a 32px menu row. */
  dense?: boolean;
};

// A button with nothing to do (at a limit, or the percentage at 100%) shows no hover.
const NO_HOVER_SX = { '&[aria-disabled="true"]:hover': { backgroundColor: 'transparent' } } as const;
const UNAVAILABLE_SX = { '&[aria-disabled="true"]': { opacity: 0.4, cursor: 'default' }, ...NO_HOVER_SX } as const;

/** Smaller / current percentage (click to reset) / larger, for the account's `textSize` preference. */
export function TextSizeStepper({ testId, inMenu = false, dense = false }: TextSizeStepperProps) {
  const { t } = useTranslation();
  const { settings, updatePreferences } = useUserSettings();
  const size = settings.textSize;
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
      if (target !== null) void updatePreferences({ textSize: target });
    },
    ...(inMenu ? { role: 'menuitem', tabIndex: -1 } : {}),
  });

  const smallerLabel = t('textSize.smaller', 'Smaller text');
  const largerLabel = t('textSize.larger', 'Larger text');
  const resetLabel = t('textSize.reset', 'Reset to 100%');

  return (
    <MenuPill dense={dense}>
      <IconButton
        {...buttonProps(smaller)}
        aria-label={smallerLabel}
        data-testid={`${testId}-smaller-btn`}
        sx={[menuPillButtonSx(false, dense), UNAVAILABLE_SX]}
      >
        <RemoveIcon sx={{ fontSize: dense ? '0.875rem' : '0.9375rem' }} />
      </IconButton>
      <Tooltip title={reset === null ? '' : resetLabel} disableInteractive>
        <Button
          {...buttonProps(reset)}
          aria-label={reset === null ? `${size}%` : `${size}%, ${resetLabel}`}
          data-testid={`${testId}-reset-btn`}
          sx={[
            menuPillButtonSx(false, dense),
            {
              // About as wide as a three-digit percentage, so 90% does not shrink the pill.
              minWidth: '2.25rem',
              px: '2px',
              fontSize: 'xs',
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
        aria-label={largerLabel}
        data-testid={`${testId}-larger-btn`}
        sx={[menuPillButtonSx(false, dense), UNAVAILABLE_SX]}
      >
        <AddIcon sx={{ fontSize: dense ? '0.875rem' : '0.9375rem' }} />
      </IconButton>
    </MenuPill>
  );
}
