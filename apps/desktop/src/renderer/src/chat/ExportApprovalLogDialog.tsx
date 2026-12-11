import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import Chip from '@mui/joy/Chip';
import FormControl from '@mui/joy/FormControl';
import FormLabel from '@mui/joy/FormLabel';
import Modal from '@mui/joy/Modal';
import ModalClose from '@mui/joy/ModalClose';
import ModalDialog from '@mui/joy/ModalDialog';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Skeleton from '@mui/joy/Skeleton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type {
  ApprovalLogExportOptions,
  ApprovalLogExportPreview,
  ApprovalLogExportRange,
} from '@shared/approvalLogExport';

const RANGE_LABELS: Record<ApprovalLogExportRange, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'All time',
};
const RANGES = Object.keys(RANGE_LABELS) as ApprovalLogExportRange[];

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; asOf: number; text: string; callCount: number; chatsNamed: number }
  | { status: 'error' };

type SaveError = 'read' | 'save' | null;

function countLabel(callCount: number, chatsNamed: number, includeDetails: boolean): string {
  const calls = `${callCount} ${callCount === 1 ? 'call' : 'calls'}`;
  return includeDetails ? `(${calls}, ${chatsNamed} ${chatsNamed === 1 ? 'chat' : 'chats'} named)` : `(${calls})`;
}

/**
 * Previews and saves the approval log export. The preview and the file both come from main's
 * buildApprovalLogExport, and a save reuses the instant the shown preview was built for, so the
 * file is the preview. Nothing is sent anywhere; the user picks where the file goes.
 */
export function ExportApprovalLogDialog({
  open,
  sessionId,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** The chat the dialog starts filtered to; null for all chats. */
  sessionId: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const titleId = useId();
  const [range, setRange] = useState<ApprovalLogExportRange>('7d');
  const [onlyAsked, setOnlyAsked] = useState(true);
  const [includeDetails, setIncludeDetails] = useState(false);
  const [chatFilter, setChatFilter] = useState<string | null>(sessionId);
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<SaveError>(null);
  const requestCounter = useRef(0);

  // Each time the dialog opens it starts from the defaults, for the chat it was opened for.
  useEffect(() => {
    if (!open) return;
    setRange('7d');
    setOnlyAsked(true);
    setIncludeDetails(false);
    setChatFilter(sessionId);
    setSaveError(null);
  }, [open, sessionId]);

  const optionsFor = useCallback(
    (asOf: number): ApprovalLogExportOptions => ({
      range,
      onlyAsked,
      includeDetails,
      ...(chatFilter ? { sessionId: chatFilter } : {}),
      asOf,
    }),
    [range, onlyAsked, includeDetails, chatFilter]
  );

  useEffect(() => {
    if (!open) return;
    const request = ++requestCounter.current;
    setPreview({ status: 'loading' });
    setSaveError(null);
    const asOf = Date.now();
    window.b4m.permissions.previewApprovalLogExport(optionsFor(asOf)).then(
      (result: ApprovalLogExportPreview) => {
        if (request !== requestCounter.current) return;
        setPreview(
          result.ok
            ? { status: 'ready', asOf, text: result.text, callCount: result.callCount, chatsNamed: result.chatsNamed }
            : { status: 'error' }
        );
      },
      () => {
        if (request === requestCounter.current) setPreview({ status: 'error' });
      }
    );
  }, [open, optionsFor]);

  const save = async () => {
    if (preview.status !== 'ready' || preview.callCount === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await window.b4m.permissions.saveApprovalLogExport(optionsFor(preview.asOf));
      if (!result.ok) setSaveError(result.error === 'unreadable' ? 'read' : 'save');
      else if (result.saved) onSaved();
    } catch {
      setSaveError('save');
    } finally {
      setSaving(false);
    }
  };

  const canSave = preview.status === 'ready' && preview.callCount > 0 && !saving;
  const errorText =
    preview.status === 'error' || saveError === 'read'
      ? 'Could not read the approval log.'
      : saveError === 'save'
        ? 'Could not save the file.'
        : null;

  return (
    <Modal open={open} onClose={onClose} data-testid="export-approval-log-dialog">
      <ModalDialog
        aria-labelledby={titleId}
        sx={{ width: 'calc(100% - 32px)', maxWidth: 640, maxHeight: 'calc(100% - 32px)', overflow: 'auto' }}
      >
        <ModalClose data-testid="export-approval-log-close-btn" />
        <Typography id={titleId} level="title-lg">
          Export approval log
        </Typography>
        {chatFilter && (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Chip size="sm" variant="soft" color="neutral" data-testid="export-approval-log-chat-chip">
              Current chat only
            </Chip>
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={() => setChatFilter(null)}
              data-testid="export-approval-log-all-chats-btn"
            >
              Show all chats
            </Button>
          </Stack>
        )}
        <Stack spacing={1.5}>
          <FormControl>
            <FormLabel>Date range</FormLabel>
            <Select
              autoFocus
              value={range}
              onChange={(_event, value) => value && setRange(value)}
              sx={{ maxWidth: 220 }}
              slotProps={{ button: { 'data-testid': 'export-approval-log-range-select' } }}
            >
              {RANGES.map(value => (
                <Option key={value} value={value} data-testid={`export-approval-log-range-${value}`}>
                  {RANGE_LABELS[value]}
                </Option>
              ))}
            </Select>
          </FormControl>
          <Checkbox
            label="Only calls that asked"
            checked={onlyAsked}
            onChange={event => setOnlyAsked(event.target.checked)}
            slotProps={{ input: { 'data-testid': 'export-approval-log-only-asked' } }}
          />
          <Box>
            <Checkbox
              label="Include chat titles and full command text"
              checked={includeDetails}
              onChange={event => setIncludeDetails(event.target.checked)}
              slotProps={{ input: { 'data-testid': 'export-approval-log-include-details' } }}
            />
            <Typography
              level="body-xs"
              color={includeDetails ? 'warning' : 'neutral'}
              sx={{ ml: 3.5, mt: 0.25 }}
              data-testid="export-approval-log-details-note"
            >
              {includeDetails
                ? 'Chat titles and commands will be included. Check the preview before saving.'
                : 'Off by default. Turn on only if the maintainers ask.'}
            </Typography>
          </Box>
        </Stack>

        <Box>
          <Typography level="title-sm" sx={{ mb: 0.5 }}>
            Preview{' '}
            <Typography level="body-sm" component="span" aria-live="polite" data-testid="export-approval-log-count">
              {preview.status === 'ready' ? countLabel(preview.callCount, preview.chatsNamed, includeDetails) : ''}
            </Typography>
          </Typography>
          <Box
            role="region"
            aria-label="Export preview"
            // Focusable so the keyboard can scroll a long preview.
            tabIndex={0}
            data-testid="export-approval-log-preview"
            sx={{
              bgcolor: 'background.level1',
              borderRadius: 'sm',
              p: 1.25,
              maxHeight: 180,
              minHeight: 72,
              overflow: 'auto',
            }}
          >
            {preview.status === 'loading' && (
              <Stack spacing={1} data-testid="export-approval-log-loading">
                <Skeleton variant="text" level="body-sm" width="90%" />
                <Skeleton variant="text" level="body-sm" width="75%" />
                <Skeleton variant="text" level="body-sm" width="60%" />
              </Stack>
            )}
            {preview.status === 'ready' && preview.callCount === 0 && (
              <Typography level="body-sm" data-testid="export-approval-log-empty">
                No approval decisions match these filters.
              </Typography>
            )}
            {preview.status === 'ready' && preview.callCount > 0 && (
              <Typography
                level="body-xs"
                component="pre"
                sx={{ m: 0, fontFamily: 'monospace', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                data-testid="export-approval-log-preview-text"
              >
                {preview.text}
              </Typography>
            )}
          </Box>
        </Box>

        <Typography level="body-xs">Nothing is sent. You choose where to save the file.</Typography>
        {errorText && (
          <Alert color="danger" variant="soft" data-testid="export-approval-log-error">
            {errorText}
          </Alert>
        )}
        <Stack
          direction={{ xs: 'column-reverse', sm: 'row' }}
          spacing={1}
          sx={{ justifyContent: 'flex-end', '& > button': { width: { xs: '100%', sm: 'auto' } } }}
        >
          <Button variant="plain" color="neutral" onClick={onClose} data-testid="export-approval-log-cancel-btn">
            Cancel
          </Button>
          <Button
            onClick={() => void save()}
            disabled={!canSave}
            loading={saving}
            data-testid="export-approval-log-save-btn"
          >
            Save file...
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}
