import { useEffect, useState } from 'react';
import { Typography } from '@mui/joy';
import { useTranslation } from 'react-i18next';

export const OTC_NO_CODE_HINT_DELAY_MS = 30_000;

interface OtcNoCodeHintProps {
  testId?: string;
}

/**
 * Callers may hide this for an email domain that cannot open new accounts, never for anything that depends on
 * an account; otherwise it appears after the same delay for everyone, so it never reveals whether a code was mailed.
 */
export default function OtcNoCodeHint({ testId = 'otc-no-code-hint' }: OtcNoCodeHintProps) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), OTC_NO_CODE_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!visible) return null;
  return (
    <Typography
      role="status"
      data-testid={testId}
      level="body-sm"
      sx={{ mt: 2, textAlign: 'center', color: 'text.tertiary' }}
    >
      {t('auth.noCodeHint')}
    </Typography>
  );
}
