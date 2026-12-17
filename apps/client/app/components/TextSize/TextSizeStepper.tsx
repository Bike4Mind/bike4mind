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
};

const UNAVAILABLE_SX = { '&[aria-disabled="true"]': { opacity: 0.4, cursor: 'default' } } as const;

/** Smaller / current percentage (click to reset) / larger, for the account's `textSize` preference. */
export function TextSizeStepper({ testId, inMenu = false }: TextSizeStepperProps) {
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
    <MenuPill>
      <Tooltip title={smallerLabel} disableInteractive>
        <IconButton
          {...buttonProps(smaller)}
          aria-label={smallerLabel}
          data-testid={`${testId}-smaller-btn`}
          sx={[menuPillButtonSx(false), UNAVAILABLE_SX]}
        >
          <RemoveIcon sx={{ fontSize: '0.9375rem' }} />
        </IconButton>
      </Tooltip>
      <Tooltip title={reset === null ? '' : resetLabel} disableInteractive>
        <Button
          {...buttonProps(reset)}
          aria-label={reset === null ? `${size}%` : `${size}%, ${resetLabel}`}
          data-testid={`${testId}-reset-btn`}
          sx={[
            menuPillButtonSx(false),
            {
              minWidth: '2.75rem',
              px: 0.5,
              fontSize: 'xs',
              fontWeight: 400,
              fontVariantNumeric: 'tabular-nums',
              '&[aria-disabled="true"]': { cursor: 'default' },
            },
          ]}
        >
          {size}%
        </Button>
      </Tooltip>
      <Tooltip title={largerLabel} disableInteractive>
        <IconButton
          {...buttonProps(larger)}
          aria-label={largerLabel}
          data-testid={`${testId}-larger-btn`}
          sx={[menuPillButtonSx(false), UNAVAILABLE_SX]}
        >
          <AddIcon sx={{ fontSize: '0.9375rem' }} />
        </IconButton>
      </Tooltip>
    </MenuPill>
  );
}
