import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import LinearProgress from '@mui/joy/LinearProgress';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { formatBytes } from './Attachments';
import type { FailedUpload, PendingUpload } from './useAttachments';

const CHIP_WIDTH = 200;

function UploadingChip({ upload, onCancel }: { upload: PendingUpload; onCancel: (key: string) => void }) {
  const percent = upload.totalBytes > 0 ? Math.round((upload.sentBytes / upload.totalBytes) * 100) : 0;
  return (
    <Sheet
      variant="outlined"
      sx={{ position: 'relative', borderRadius: 'sm', p: 0.75, pr: 3, width: CHIP_WIDTH }}
      data-testid="attachment-upload-chip"
    >
      <Typography level="body-xs" noWrap title={upload.name} data-testid="attachment-upload-name">
        {upload.name}
      </Typography>
      <LinearProgress
        determinate={upload.state === 'uploading'}
        value={percent}
        size="sm"
        sx={{ my: 0.5 }}
        aria-label={`Uploading ${upload.name}`}
      />
      <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="attachment-upload-progress">
        {upload.state === 'queued'
          ? 'Waiting to upload'
          : `${formatBytes(upload.sentBytes)} of ${formatBytes(upload.totalBytes)}`}
      </Typography>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={`Cancel uploading ${upload.name}`}
        onClick={() => onCancel(upload.key)}
        sx={{ position: 'absolute', top: 0, right: 0, minHeight: 20, minWidth: 20 }}
        data-testid="attachment-upload-cancel-btn"
      >
        <Typography level="body-xs">x</Typography>
      </IconButton>
    </Sheet>
  );
}

function FailedChip({
  failure,
  onRetry,
  onDismiss,
}: {
  failure: FailedUpload;
  onRetry: (key: string) => void;
  onDismiss: (key: string) => void;
}) {
  return (
    <Sheet
      variant="soft"
      color="danger"
      sx={{ position: 'relative', borderRadius: 'sm', p: 0.75, pr: 3, width: CHIP_WIDTH }}
      data-testid="attachment-failed-chip"
    >
      <Typography level="body-xs" noWrap title={failure.name}>
        {failure.name}
      </Typography>
      <Typography level="body-xs" textColor="danger.plainColor" data-testid="attachment-failed-reason">
        {failure.reason}
      </Typography>
      <Button
        size="sm"
        variant="plain"
        color="danger"
        onClick={() => onRetry(failure.key)}
        sx={{ mt: 0.5, minHeight: 24, px: 1 }}
        data-testid="attachment-failed-retry-btn"
      >
        Retry
      </Button>
      <IconButton
        size="sm"
        variant="plain"
        color="danger"
        aria-label={`Dismiss ${failure.name}`}
        onClick={() => onDismiss(failure.key)}
        sx={{ position: 'absolute', top: 0, right: 0, minHeight: 20, minWidth: 20 }}
        data-testid="attachment-failed-dismiss-btn"
      >
        <Typography level="body-xs">x</Typography>
      </IconButton>
    </Sheet>
  );
}

/**
 * The composer's files still on their way to the session's host, and the ones that did not get
 * there with the reason why. Sits beside the attached files (AttachmentRow).
 */
export function UploadChips({
  uploads,
  failed,
  onCancel,
  onRetry,
  onDismiss,
}: {
  uploads: readonly PendingUpload[];
  failed: readonly FailedUpload[];
  onCancel: (key: string) => void;
  onRetry: (key: string) => void;
  onDismiss: (key: string) => void;
}) {
  if (uploads.length === 0 && failed.length === 0) return null;
  return (
    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap data-testid="attachment-upload-row">
      {uploads.map(upload => (
        <UploadingChip key={upload.key} upload={upload} onCancel={onCancel} />
      ))}
      {failed.map(failure => (
        <FailedChip key={failure.key} failure={failure} onRetry={onRetry} onDismiss={onDismiss} />
      ))}
    </Stack>
  );
}
