import { useState } from 'react';
import { Box, Button, Card, Typography } from '@mui/joy';
import { api } from '@client/app/contexts/ApiContext';
import { EMAIL_LAKE_DIGEST_UNSUBSCRIBE_PATH, getEmailLinkToken } from '@client/app/utils/emailLinkToken';

type Status = 'idle' | 'working' | 'done' | 'failed';

/** Needs a click, so a mail scanner that opens the link cannot unsubscribe anyone. */
export default function LakeDigestUnsubscribePage() {
  const [token] = useState(() => getEmailLinkToken(EMAIL_LAKE_DIGEST_UNSUBSCRIBE_PATH));
  const [status, setStatus] = useState<Status>('idle');

  const confirm = async () => {
    if (!token) return;
    setStatus('working');
    try {
      await api.post('/api/email/lake-digest/unsubscribe', { token });
      setStatus('done');
    } catch {
      setStatus('failed');
    }
  };

  const message = !token
    ? 'This unsubscribe link is not valid. Please use the link from your email.'
    : status === 'done'
      ? 'Done. You will not get this digest any more.'
      : status === 'failed'
        ? 'This link could not be used. It may be invalid.'
        : 'Stop these daily data lake digest emails?';

  return (
    <Box
      sx={{
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        minHeight: '100vh',
        bgcolor: 'background.surface',
        p: 2,
      }}
    >
      <Card sx={{ maxWidth: 500, width: '100%', textAlign: 'center', p: 4 }}>
        <Typography level="h4" sx={{ mb: 2 }} data-testid="lake-digest-unsub-message">
          {message}
        </Typography>
        {token && status !== 'done' && (
          <Button onClick={confirm} loading={status === 'working'} data-testid="lake-digest-unsub-confirm-btn">
            Unsubscribe
          </Button>
        )}
      </Card>
    </Box>
  );
}
