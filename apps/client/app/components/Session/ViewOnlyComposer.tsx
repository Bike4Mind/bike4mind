import type { ReactNode } from 'react';
import { Box, Typography } from '@mui/joy';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import { useTranslation } from 'react-i18next';
import { useCollaborator } from '@client/app/hooks/useCollaborator';

/** Stands in for the composer when the viewer may read the notebook but not send into it. */
export function ViewOnlyComposer({ ownerId, action }: { ownerId: string; action?: ReactNode }) {
  const { t } = useTranslation();
  const owner = useCollaborator(ownerId);
  return (
    <Box
      data-testid="session-view-only-composer"
      sx={theme => ({
        mx: 'auto',
        mb: '8px',
        width: '100%',
        maxWidth: '950px',
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        px: '16px',
        py: '14px',
        border: '1px solid',
        borderColor: 'border.solid',
        borderRadius: '.625rem .625rem 8px 8px',
        backgroundColor: theme.palette.background.level1,
        color: 'text.tertiary',
        cursor: 'not-allowed',
      })}
    >
      <LockOutlinedIcon fontSize="small" />
      <Typography level="body-sm" textColor="inherit" role="status" sx={{ flex: 1, minWidth: 0 }}>
        {owner.name
          ? t(
              'session.viewOnly.askOwner',
              'You can view this notebook. Ask {{name}} for edit access to send messages.',
              {
                name: owner.name,
              }
            )
          : t(
              'session.viewOnly.askAnyOwner',
              'You can view this notebook. Ask its owner for edit access to send messages.'
            )}
      </Typography>
      {action}
    </Box>
  );
}
