import { useState } from 'react';
import { FormControl, FormLabel, Stack, Typography } from '@mui/joy';
import type { ComponentState } from '@bike4mind/common/status';
import {
  useClearComponentOverride,
  useSetComponentOverride,
  type ComponentWriteResult,
  type StatusComponentRow,
} from '@client/app/hooks/data/statusPage';
import { ADMIN_REASON_PRESETS, ActionDialog, ChangePreview, SegmentedControl } from '../shared';
import { DISPLAY_STATE_LABELS, PIN_DURATIONS, PIN_STATES, SUPPRESS_DURATIONS, probedState } from './statusPageLabels';
import { WriteErrorAlert } from './statusWriteErrors';

export type ComponentDialogMode = 'pin' | 'suppress' | 'clear';

type Props = {
  component: StatusComponentRow;
  mode: ComponentDialogMode;
  onClose: () => void;
  onDone: (result: ComponentWriteResult, message: string) => void;
};

/** Mount it only while open: its form state resets with each mount. */
export function ComponentOverrideDialog({ component, mode, onClose, onDone }: Props) {
  const setOverride = useSetComponentOverride();
  const clearOverride = useClearComponentOverride();
  const [state, setState] = useState<ComponentState>('degraded');
  const [duration, setDuration] = useState<string>('60');
  const [error, setError] = useState<unknown>(null);
  const testId = `status-component-${mode}-dialog`;
  const current = probedState(component);
  const currentLabel = current ? DISPLAY_STATE_LABELS[current] : 'No probes';

  const submit = async (reason: string) => {
    setError(null);
    try {
      if (mode === 'clear') {
        const result = await clearOverride.mutateAsync({
          slug: component.publicSlug,
          version: component.version,
          reason,
        });
        onDone(result, 'Override cleared.');
        return;
      }
      const durationMinutes = Number(duration);
      const result = await setOverride.mutateAsync({
        slug: component.publicSlug,
        version: component.version,
        input:
          mode === 'pin'
            ? { kind: 'pin', state, durationMinutes, reason }
            : { kind: 'suppress', durationMinutes, reason },
      });
      onDone(result, mode === 'pin' ? 'Component pinned.' : 'Alerts suppressed.');
    } catch (failure) {
      setError(failure);
      throw failure;
    }
  };

  const copy = {
    pin: {
      title: 'Pin component state',
      description: 'The public page shows this state until the pin ends, whatever the probes report.',
      confirm: 'Pin state',
      presets: ADMIN_REASON_PRESETS.statusPin,
    },
    suppress: {
      title: 'Suppress automatic state',
      description: 'Probe failures stop changing the public state until the suppression ends.',
      confirm: 'Suppress',
      presets: ADMIN_REASON_PRESETS.statusSuppress,
    },
    clear: {
      title: 'Clear override',
      description: 'The public state follows the probes again right away.',
      confirm: 'Clear override',
      presets: ADMIN_REASON_PRESETS.statusOverrideClear,
    },
  }[mode];

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={copy.title}
      description={copy.description}
      reasonPresets={copy.presets}
      confirmLabel={copy.confirm}
      pending={setOverride.isPending || clearOverride.isPending}
      onConfirm={submit}
      data-testid={testId}
    >
      <Stack gap={2}>
        <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
          {component.name}
        </Typography>
        {mode === 'pin' && (
          <FormControl>
            <FormLabel>State</FormLabel>
            <SegmentedControl
              options={PIN_STATES.map(value => ({ value, label: DISPLAY_STATE_LABELS[value] }))}
              value={state}
              onChange={setState}
              aria-label="State"
              data-testid={`${testId}-state`}
            />
          </FormControl>
        )}
        {mode !== 'clear' && (
          <FormControl>
            <FormLabel>For</FormLabel>
            <SegmentedControl
              options={mode === 'pin' ? PIN_DURATIONS : SUPPRESS_DURATIONS}
              value={duration}
              onChange={setDuration}
              aria-label="Duration"
              data-testid={`${testId}-duration`}
            />
          </FormControl>
        )}
        {mode === 'pin' && (
          <ChangePreview before={currentLabel} after={DISPLAY_STATE_LABELS[state]} data-testid={`${testId}-preview`} />
        )}
        <WriteErrorAlert error={error} testId={`${testId}-error`} />
      </Stack>
    </ActionDialog>
  );
}
