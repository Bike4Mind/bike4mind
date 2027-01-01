import { Alert, Stack, Typography } from '@mui/joy';
import { useTranslation } from 'react-i18next';

/** Shown on the code step to everyone on a domain that cannot open new accounts, with or without an account. */
export default function EmailNotAcceptedNotice() {
  const { t } = useTranslation();
  return (
    <Alert
      color="warning"
      variant="soft"
      role="status"
      sx={{ width: '100%', mb: 2, alignItems: 'flex-start' }}
      data-testid="login-email-not-accepted-notice"
    >
      <Stack spacing={0.5}>
        <Typography level="title-sm" color="warning">
          {t('auth.emailNotAcceptedTitle')}
        </Typography>
        <Typography level="body-sm" color="warning">
          {t('auth.emailNotAccepted')}
        </Typography>
      </Stack>
    </Alert>
  );
}
