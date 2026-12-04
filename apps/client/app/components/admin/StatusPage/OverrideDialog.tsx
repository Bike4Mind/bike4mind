import { useState } from 'react';
import { FormControl, FormLabel, Option, Select, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import { COMPONENT_STATES, type ComponentState } from '@bike4mind/common/status';
import {
  classifyStatusWriteError,
  useStatusWrite,
  type StatusComponentRow,
} from '@client/app/hooks/data/adminStatusPage';
import { ActionDialog } from '../shared';
import { ADMIN_REASON_PRESETS } from '../shared/adminReason';
import { STATE_LABELS, activeOverride } from './statusPageModel';
import { announceWrite } from './announceWrite';

export type OverrideMode = 'pin' | 'suppress' | 'clear';

const PIN_DURATIONS = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 1440, label: '24 hours' },
  { minutes: 10080, label: '7 days' },
] as const;
const MAX_SUPPRESSION_MINUTES = 24 * 60;

export function OverrideDialog({
  mode,
  component,
  onClose,
}: {
  mode: OverrideMode;
  component: StatusComponentRow;
  onClose: () => void;
}) {
  const write = useStatusWrite();
  const [state, setState] = useState<ComponentState>('major_outage');
  const [minutes, setMinutes] = useState<number>(60);
  const durations = PIN_DURATIONS.filter(option => mode === 'pin' || option.minutes <= MAX_SUPPRESSION_MINUTES);
  const current = activeOverride(component);

  const confirm = async (reason: string) => {
    try {
      const response = await write.mutateAsync({
        method: mode === 'clear' ? 'DELETE' : 'POST',
        path: `/components/${component.publicSlug}/override`,
        body:
          mode === 'clear'
            ? { version: component.version, reason }
            : {
                version: component.version,
                kind: mode,
                ...(mode === 'pin' ? { state } : {}),
                durationMinutes: minutes,
                reason,
              },
      });
      announceWrite(response, mode === 'clear' ? 'Cleared' : mode === 'pin' ? 'Pinned' : 'Suppressed');
      onClose();
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind !== 'cancelled') toast.error(failure.message);
      throw error;
    }
  };

  const title = { pin: 'Pin state', suppress: 'Suppress automatic state', clear: 'Clear override' }[mode];
  const description = {
    pin: `Hold ${component.name} at one state on the public page until the time runs out.`,
    suppress: `Ignore the automatic state of ${component.name} for a while, for example during planned work.`,
    clear: current
      ? `Remove the active ${current.kind === 'pin' ? 'pin' : 'suppression'} on ${component.name}. The automatic state applies again.`
      : `${component.name} has no active pin or suppression.`,
  }[mode];

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={title}
      description={description}
      reasonPresets={
        mode === 'clear' ? ADMIN_REASON_PRESETS.statusComponentClear : ADMIN_REASON_PRESETS.statusComponentOverride
      }
      confirmLabel={title}
      onConfirm={confirm}
      blockedReason={mode === 'clear' && !current ? 'There is nothing to clear.' : null}
      data-testid="status-override-dialog"
    >
      {mode !== 'clear' && (
        <Stack gap={1.5}>
          {mode === 'pin' && (
            <FormControl>
              <FormLabel>State to hold</FormLabel>
              <Select
                value={state}
                onChange={(_, next) => next && setState(next)}
                slotProps={{ button: { 'data-testid': 'status-override-state' } }}
              >
                {COMPONENT_STATES.map(option => (
                  <Option key={option} value={option}>
                    {STATE_LABELS[option]}
                  </Option>
                ))}
              </Select>
            </FormControl>
          )}
          <FormControl>
            <FormLabel>For how long</FormLabel>
            <Select
              value={minutes}
              onChange={(_, next) => next && setMinutes(next)}
              slotProps={{ button: { 'data-testid': 'status-override-duration' } }}
            >
              {durations.map(option => (
                <Option key={option.minutes} value={option.minutes}>
                  {option.label}
                </Option>
              ))}
            </Select>
          </FormControl>
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            The change is public as soon as it is saved.
          </Typography>
        </Stack>
      )}
    </ActionDialog>
  );
}
