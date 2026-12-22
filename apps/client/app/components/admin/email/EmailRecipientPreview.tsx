import { useEffect, type ReactNode } from 'react';
import { Alert, Box, Button, CircularProgress, IconButton, Option, Select, Sheet, Stack, Typography } from '@mui/joy';
import RefreshIcon from '@mui/icons-material/Refresh';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import { usePreviewForUser } from '@client/app/hooks/data/emailMarketing';

export interface PreviewRecipientChoice {
  id: string;
  type: 'user' | 'subscriber';
}

interface SampleRecipient {
  id: string;
  email: string;
  name?: string;
  type: string;
}

interface EmailRecipientPreviewProps {
  /** Unset for an unsaved campaign: the preview renders the saved job server-side. */
  jobId?: string;
  isDirty: boolean;
  isTestMode: boolean;
  currentUserId?: string;
  sampleRecipients?: SampleRecipient[];
  /** null previews as the signed-in admin. */
  selection: PreviewRecipientChoice | null;
  onSelectionChange: (selection: PreviewRecipientChoice | null) => void;
  onOpenFullscreen?: () => void;
  title?: ReactNode;
  frameTitle?: string;
  testIdPrefix?: string;
  /** True once the saved campaign's preview has loaded and is current; the send step waits on it. */
  onReadyChange?: (ready: boolean) => void;
  /** The bonus tokens the current preview left unfilled; the campaign cannot be sent while any remain. */
  onUnresolvedTokensChange?: (tokens: string[]) => void;
}

const ME = '__me__';
const optionValue = (choice: PreviewRecipientChoice) => `${choice.type}:${choice.id}`;

/**
 * The saved job rendered for one recipient by the same code the send worker runs (preview-for-user
 * route), so subject, preheader, HTML and text part match what that recipient would receive.
 */
export default function EmailRecipientPreview({
  jobId,
  isDirty,
  isTestMode,
  currentUserId,
  sampleRecipients,
  selection,
  onSelectionChange,
  onOpenFullscreen,
  title,
  frameTitle = 'Email Preview',
  testIdPrefix = 'email-job-preview',
  onReadyChange,
  onUnresolvedTokensChange,
}: EmailRecipientPreviewProps) {
  const target = selection ?? (currentUserId ? { id: currentUserId, type: 'user' as const } : null);
  const preview = usePreviewForUser(jobId && target ? { jobId, userId: target.id, type: target.type } : null);
  const ready = Boolean(!isDirty && preview.data && !preview.isFetching && !preview.isError);
  useEffect(() => {
    onReadyChange?.(ready);
  }, [ready, onReadyChange]);
  const unresolvedTokens = preview.data?.unresolvedTokens?.join(', ') ?? '';
  useEffect(() => {
    onUnresolvedTokensChange?.(unresolvedTokens ? unresolvedTokens.split(', ') : []);
  }, [unresolvedTokens, onUnresolvedTokensChange]);
  // A 'direct' recipient is a bare address with no user or subscriber record to render against.
  const choices = (sampleRecipients ?? []).filter(
    (r): r is SampleRecipient & PreviewRecipientChoice => r.type === 'user' || r.type === 'subscriber'
  );

  return (
    <Stack sx={{ flex: 1, minHeight: 0 }} data-testid={testIdPrefix}>
      <Box
        data-testid={`${testIdPrefix}-header`}
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 1,
          p: 2,
          borderBottom: '1px solid',
          borderColor: 'divider',
        }}
      >
        {title}
        <Select
          size="sm"
          value={selection ? optionValue(selection) : ME}
          onChange={(_, value) => {
            const picked = choices.find(r => optionValue(r) === value);
            onSelectionChange(picked ? { id: picked.id, type: picked.type } : null);
          }}
          disabled={!jobId}
          sx={{ minWidth: { xs: '100%', sm: 250 }, flex: 1, maxWidth: 420 }}
          slotProps={{ button: { 'aria-label': 'Preview as' } }}
          data-testid={`${testIdPrefix}-recipient-select`}
        >
          <Option value={ME} disabled={!currentUserId}>
            Me
          </Option>
          {choices.map(r => (
            <Option key={optionValue(r)} value={optionValue(r)}>
              {r.email}
              {r.name ? ` - ${r.name}` : ''}
            </Option>
          ))}
        </Select>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<RefreshIcon />}
          onClick={() => preview.refetch()}
          disabled={!jobId || !target || isDirty}
          data-testid={`${testIdPrefix}-refresh-btn`}
        >
          Refresh
        </Button>
        {onOpenFullscreen && (
          <IconButton
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={onOpenFullscreen}
            disabled={!preview.data}
            title="Full screen preview"
            data-testid="email-job-fullscreen-btn"
          >
            <FullscreenIcon />
          </IconButton>
        )}
      </Box>

      {isDirty && jobId && (
        <Alert size="sm" color="warning" sx={{ m: 2, mb: 0 }} data-testid={`${testIdPrefix}-dirty`}>
          Save to preview your changes. This shows the last saved version.
        </Alert>
      )}

      {!jobId ? (
        <Typography level="body-md" sx={{ p: 2, color: 'neutral.500' }} data-testid={`${testIdPrefix}-unsaved`}>
          Save the campaign to preview it.
        </Typography>
      ) : preview.isError ? (
        <Alert color="danger" sx={{ m: 2 }} data-testid={`${testIdPrefix}-error`}>
          Could not render the preview for this recipient.
        </Alert>
      ) : !preview.data ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', p: 4 }}>
          {preview.isLoading && <CircularProgress size="sm" />}
        </Box>
      ) : (
        <Stack spacing={1.5} sx={{ p: 2, flex: 1, minHeight: 0 }}>
          {preview.data.unresolvedTokens && preview.data.unresolvedTokens.length > 0 && (
            <Alert size="sm" color="warning" data-testid="email-compose-unresolved-tokens">
              {preview.data.unresolvedTokens.join(', ')} {preview.data.unresolvedTokens.length === 1 ? 'has' : 'have'}{' '}
              no bonus to fill {preview.data.unresolvedTokens.length === 1 ? 'it' : 'them'}. Add the bonus in Reward or
              remove the token; the campaign cannot be sent until then.
            </Alert>
          )}
          <Box>
            <Typography level="body-xs" sx={{ color: 'neutral.500' }}>
              Subject
            </Typography>
            <Typography level="body-md" fontWeight="md" data-testid={`${testIdPrefix}-subject`}>
              {isTestMode ? '[TEST] ' : ''}
              {preview.data.subject || 'No subject'}
            </Typography>
            <Typography level="body-xs" sx={{ color: 'neutral.500', mt: 1 }}>
              Preheader
            </Typography>
            <Typography level="body-sm" data-testid={`${testIdPrefix}-preheader`}>
              {preview.data.preheader || 'None'}
            </Typography>
          </Box>
          <Sheet
            variant="outlined"
            sx={{ borderRadius: 'md', overflow: 'hidden', bgcolor: 'white', flex: 1, minHeight: 300 }}
          >
            <iframe
              srcDoc={preview.data.html}
              // Opaque-origin, no scripts: rendered email HTML must not run with the admin's app-origin session.
              sandbox=""
              style={{ width: '100%', height: '100%', border: 'none' }}
              title={frameTitle}
              data-testid={`${testIdPrefix}-iframe`}
            />
          </Sheet>
          <Box>
            <Typography level="body-xs" sx={{ color: 'neutral.500', mb: 0.5 }}>
              Plain-text part
            </Typography>
            <Sheet variant="soft" sx={{ borderRadius: 'md', maxHeight: 240, overflow: 'auto', p: 1.5 }}>
              <Box
                component="pre"
                sx={{ m: 0, whiteSpace: 'pre-wrap', fontFamily: 'code', fontSize: 'sm' }}
                data-testid={`${testIdPrefix}-text`}
              >
                {preview.data.text}
              </Box>
            </Sheet>
          </Box>
        </Stack>
      )}
    </Stack>
  );
}
