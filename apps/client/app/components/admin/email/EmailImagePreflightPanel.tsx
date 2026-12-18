import { useState } from 'react';
import { Alert, Box, Button, Chip, List, ListItem, Stack, Typography } from '@mui/joy';
import FactCheckIcon from '@mui/icons-material/FactCheck';
import { api } from '@client/app/contexts/ApiContext';
import { getErrorMessage } from '@client/app/utils/error';

// Shape returned by pages/api/admin/email/image-preflight.ts (server/email/emailImagePreflight.ts).
interface PreflightImageResult {
  src: string;
  ok: boolean;
  reason?: string;
  status?: number;
  contentType?: string;
}
interface PreflightResponse {
  ok: boolean;
  results: PreflightImageResult[];
}

const REASON_TEXT: Record<string, string> = {
  'not-https': 'Not an https URL',
  'host-not-allowed': "Not hosted on this site's CDN or app host",
  'unresolved-variable': 'Contains a template variable',
  'not-2xx': 'Not reachable',
  'not-image': 'Not an image',
  'fetch-failed': 'Could not be fetched',
  blocked: 'Blocked',
  'too-many-images': 'Too many images to check',
};

const reasonText = (r: PreflightImageResult) => {
  const text = (r.reason && REASON_TEXT[r.reason]) || 'Failed';
  if (r.reason === 'not-2xx' && r.status) return `${text} (HTTP ${r.status})`;
  if (r.reason === 'not-image' && r.contentType) return `${text} (${r.contentType})`;
  return text;
};

interface EmailImagePreflightPanelProps {
  html: string;
}

export default function EmailImagePreflightPanel({ html }: EmailImagePreflightPanelProps) {
  const [checking, setChecking] = useState(false);
  // Keyed by the html it was computed for, so an edit hides a stale result without an effect.
  const [checked, setChecked] = useState<{ html: string; result: PreflightResponse } | null>(null);
  const [error, setError] = useState<{ html: string; message: string } | null>(null);
  const result = checked?.html === html ? checked.result : null;
  const errorMessage = error?.html === html ? error.message : null;

  const runCheck = async () => {
    setChecking(true);
    setError(null);
    try {
      const response = await api.post<PreflightResponse>('/api/admin/email/image-preflight', { html });
      setChecked({ html, result: response.data });
    } catch (err) {
      setError({ html, message: getErrorMessage(err) });
    } finally {
      setChecking(false);
    }
  };

  const problems = result?.results.filter(r => !r.ok).length ?? 0;

  return (
    <Box data-testid="email-image-preflight">
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        startDecorator={<FactCheckIcon />}
        loading={checking}
        disabled={checking || !html.trim()}
        onClick={runCheck}
        data-testid="email-image-preflight-btn"
      >
        Check images
      </Button>
      {errorMessage && (
        <Alert color="danger" size="sm" sx={{ mt: 1 }} data-testid="email-image-preflight-error">
          {errorMessage}
        </Alert>
      )}
      {result && (
        <Stack spacing={1} sx={{ mt: 1 }}>
          <Alert color={result.ok ? 'success' : 'warning'} size="sm" data-testid="email-image-preflight-summary">
            {result.results.length === 0
              ? 'No images found.'
              : result.ok
                ? `All ${result.results.length} images OK.`
                : `${problems} ${problems === 1 ? 'problem' : 'problems'} found. Fix these before sending.`}
          </Alert>
          {result.results.length > 0 && (
            <List size="sm">
              {result.results.map((r, i) => (
                <ListItem key={r.src} data-testid={`email-image-preflight-result-${i}`}>
                  <Chip size="sm" variant="soft" color={r.ok ? 'success' : 'danger'}>
                    {r.ok ? 'OK' : reasonText(r)}
                  </Chip>
                  <Typography level="body-xs" sx={{ wordBreak: 'break-all', fontFamily: 'monospace' }}>
                    {r.src}
                  </Typography>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>
      )}
    </Box>
  );
}
