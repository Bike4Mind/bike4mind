import { useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import {
  classifyStatusWriteError,
  useStatusPreview,
  useStatusWrite,
  type StatusPreviewFile,
} from '@client/app/hooks/data/adminStatusPage';
import { EmptyState, ErrorState, LoadingState, SectionCard, StatusChip, UpdatingBar } from '../shared';
import { announceWrite } from './announceWrite';
import { formatStamp, useStatusPermissions } from './statusPageModel';

const CHANGE_TONES = { new: 'info', changed: 'warn', unchanged: 'neutral' } as const;

/** Stored JSON is shown indented so a change reads line by line; anything else is shown as stored. */
const readable = (body: string): string => {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
};

function PreviewFile({ file }: { file: StatusPreviewFile }) {
  const [open, setOpen] = useState(file.change !== 'unchanged');
  return (
    <SectionCard
      title={file.key}
      body="custom"
      data-testid={`status-preview-file-${file.key}`}
      action={
        <Stack direction="row" gap={1} alignItems="center">
          <StatusChip
            tone={CHANGE_TONES[file.change]}
            label={file.change}
            data-testid={`status-preview-change-${file.key}`}
          />
          <Button
            size="sm"
            variant="plain"
            aria-expanded={open}
            onClick={() => setOpen(value => !value)}
            data-testid={`status-preview-toggle-${file.key}`}
          >
            {open ? 'Hide' : 'Show'}
          </Button>
        </Stack>
      }
    >
      {open && (
        <Box
          component="pre"
          data-testid={`status-preview-body-${file.key}`}
          sx={{
            m: 0,
            p: 2,
            overflowX: 'auto',
            fontSize: 12,
            color: 'admin.ink',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
          }}
        >
          {readable(file.body)}
        </Box>
      )}
    </SectionCard>
  );
}

/** The exact public files a publish would write now, as plain text, with what changed against the stored copy. */
export function PlainTextPreview() {
  const query = useStatusPreview();
  const write = useStatusWrite();
  const { canManage } = useStatusPermissions();

  const publishNow = async () => {
    try {
      announceWrite(await write.mutateAsync({ method: 'POST', path: '/publish' }), 'Published');
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind !== 'cancelled') toast.error(failure.message);
    }
  };

  if (query.isLoading) return <LoadingState label="Building the preview" />;
  if (query.isError || !query.data) {
    return <ErrorState message="Could not build the preview." onRetry={() => void query.refetch()} />;
  }
  const { files, deleteKeys, warnings, generatedAt } = query.data;
  const changed = files.filter(file => file.change !== 'unchanged').length;

  return (
    <Stack gap={1.5} data-testid="status-preview">
      <UpdatingBar active={query.isFetching} />
      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap" justifyContent="space-between">
        <Typography level="body-sm" data-testid="status-preview-summary" sx={{ color: 'admin.inkMuted' }}>
          {changed === 0 ? 'Nothing would change.' : `${changed} of ${files.length} files would change.`} Built{' '}
          {formatStamp(generatedAt)}.
        </Typography>
        <Stack direction="row" gap={1}>
          <Button
            variant="outlined"
            size="sm"
            onClick={() => void query.refetch()}
            data-testid="status-preview-refresh-btn"
          >
            Refresh preview
          </Button>
          {canManage && (
            <Button
              size="sm"
              loading={write.isPending}
              onClick={() => void publishNow()}
              data-testid="status-publish-now-btn"
            >
              Publish now
            </Button>
          )}
        </Stack>
      </Stack>
      {warnings.map(warning => (
        <Typography key={warning} level="body-sm" data-testid="status-preview-warning">
          {warning}
        </Typography>
      ))}
      {deleteKeys.length > 0 && (
        <Typography level="body-sm" data-testid="status-preview-deletes">
          A publish would also remove: {deleteKeys.join(', ')}
        </Typography>
      )}
      {files.length === 0 ? (
        <EmptyState title="No public files" description="A publish would write nothing yet." action={null} />
      ) : (
        files.map(file => <PreviewFile key={file.key} file={file} />)
      )}
    </Stack>
  );
}
