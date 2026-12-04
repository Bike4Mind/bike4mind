import { useState } from 'react';
import { FormControl, FormHelperText, FormLabel, Input, Stack } from '@mui/joy';
import { toast } from 'sonner';
import {
  classifyStatusWriteError,
  useStatusWrite,
  type StatusComponentRow,
} from '@client/app/hooks/data/adminStatusPage';
import { ActionDialog } from '../shared';
import { ADMIN_REASON_PRESETS } from '../shared/adminReason';
import { announceWrite } from './announceWrite';
import { fromLocalInput, toLocalInput } from './statusPageModel';

const MAX_SPAN_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export function HistoryCorrectionDialog({
  component,
  onClose,
}: {
  component: StatusComponentRow;
  onClose: () => void;
}) {
  const write = useStatusWrite();
  const [from, setFrom] = useState(() => toLocalInput(new Date(Date.now() - HOUR_MS)));
  const [to, setTo] = useState(() => toLocalInput(new Date()));
  const [openedAt] = useState(() => Date.now());

  const fromIso = fromLocalInput(from);
  const toIso = fromLocalInput(to);
  const blockedReason = (() => {
    if (!fromIso || !toIso) return 'Set both ends of the range.';
    const span = Date.parse(toIso) - Date.parse(fromIso);
    if (span <= 0) return 'The range must end after it starts.';
    if (span > MAX_SPAN_MS) return 'A correction covers at most 7 days.';
    if (Date.parse(toIso) > openedAt + MINUTE_MS) return 'A correction cannot reach into the future.';
    return null;
  })();

  const confirm = async (reason: string) => {
    try {
      const response = await write.mutateAsync({
        method: 'POST',
        path: `/components/${component.publicSlug}/history-correction`,
        body: { version: component.version, from: fromIso, to: toIso, treatAs: 'unknown', reason },
      });
      announceWrite(response, 'History corrected');
      onClose();
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind !== 'cancelled') toast.error(failure.message);
      throw error;
    }
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Correct history"
      description={`Show the range as unknown in the uptime history of ${component.name}, for example when the probe itself was down. It cannot be undone from here.`}
      reasonPresets={ADMIN_REASON_PRESETS.statusHistoryCorrection}
      confirmLabel="Correct history"
      onConfirm={confirm}
      blockedReason={blockedReason}
      data-testid="status-history-correction-dialog"
    >
      <Stack direction="row" gap={1.5} flexWrap="wrap">
        <FormControl sx={{ flex: '1 1 200px' }}>
          <FormLabel>From</FormLabel>
          <Input
            type="datetime-local"
            value={from}
            onChange={event => setFrom(event.target.value)}
            slotProps={{ input: { 'data-testid': 'status-correction-from' } }}
          />
        </FormControl>
        <FormControl sx={{ flex: '1 1 200px' }}>
          <FormLabel>To</FormLabel>
          <Input
            type="datetime-local"
            value={to}
            onChange={event => setTo(event.target.value)}
            slotProps={{ input: { 'data-testid': 'status-correction-to' } }}
          />
          <FormHelperText>Up to 7 days, ending now or earlier.</FormHelperText>
        </FormControl>
      </Stack>
    </ActionDialog>
  );
}
