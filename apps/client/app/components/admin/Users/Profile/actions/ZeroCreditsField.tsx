import React from 'react';
import { Checkbox, Sheet, Typography } from '@mui/joy';
import { isFullAdmin } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';

/** The user update route's moderation branch takes no credit fields: only a full admin may zero them while suspending. */
export const useCanZeroCredits = (): boolean => isFullAdmin(useUser().currentUser);

/**
 * "Also set credits to 0", shared by the single-account and linked-accounts suspend dialogs. An admin
 * who may not change credits here sees it disabled and unticked, with the reason in place of `helperText`.
 */
export const ZeroCreditsField: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** What ticking it removes; left out when there is nothing to remove. */
  helperText?: string;
  testIdPrefix: string;
}> = ({ checked, onChange, helperText, testIdPrefix }) => {
  const canZeroCredits = useCanZeroCredits();
  const helper = canZeroCredits ? helperText : 'Only full administrators can change credits while suspending.';
  return (
    <Sheet
      variant="outlined"
      sx={{ p: 1.5, borderRadius: 'md', bgcolor: 'admin.surface', borderColor: 'admin.border' }}
    >
      <Checkbox
        checked={canZeroCredits && checked}
        disabled={!canZeroCredits}
        onChange={event => onChange(event.target.checked)}
        label="Also set credits to 0"
        slotProps={{ input: { 'data-testid': `${testIdPrefix}-zero-credits-checkbox` } }}
        sx={{ fontWeight: 500 }}
      />
      {helper && (
        <Typography
          level="body-sm"
          sx={{ pl: 3.5, color: 'admin.inkMuted' }}
          data-testid={`${testIdPrefix}-zero-credits-helper`}
        >
          {helper}
        </Typography>
      )}
    </Sheet>
  );
};
