import { useSettingsFromServer } from '@client/app/hooks/data/settings';
import {
  canSetTemporarily,
  TEMPORARY_SETTING_MAX_MS,
  TEMPORARY_SETTING_MIN_MS,
  type SettingKey,
} from '@bike4mind/common';
import { Box, Button, Input, Stack, Typography } from '@mui/joy';
import { useEffect, useEffectEvent, useId, useMemo, useState } from 'react';
import { SegmentedControl } from './shared/SegmentedControl';
import { StatusChip } from './shared/StatusChip';
import {
  formatEnd,
  formatEndShort,
  formatGoesBackTo,
  formatSettingValue,
  holdEndsAt,
  holdError,
  isHoldStaged,
  isOverdue,
  isTemporaryHold,
  readTemporaryState,
  toLocalInputValue,
  type Hold,
  type TemporaryState,
} from './temporarySettingDraft';

const CLOCK_TICK_MS = 30_000;
/** The design guide's minimum targets: 44px on touch, 36px on desktop. */
const TOUCH_TARGET_HEIGHT = { xs: '2.75rem', md: '2.25rem' };

const HOW_LONG_OPTIONS = [
  { value: 'keep', label: 'Keep until I change it' },
  { value: 'temporary', label: 'Temporary' },
] as const;
const DURATION_OPTIONS = [
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: 'custom', label: 'Custom' },
] as const;

/** The setting's temporary state, or null for a setting that cannot hold a temporary value. */
export function useTemporaryState(key: SettingKey): TemporaryState | null {
  const { data } = useSettingsFromServer();
  return useMemo(
    () =>
      canSetTemporarily(key)
        ? readTemporaryState(
            key,
            data?.find(row => row.settingName === key)
          )
        : null,
    [key, data]
  );
}

export function TemporaryChip({ settingKey, state }: { settingKey: SettingKey; state: TemporaryState | null }) {
  if (!state?.active) return null;
  return (
    <Box component="span" sx={{ ml: 1 }}>
      <StatusChip tone="info" label="Temporary" data-testid={`admin-setting-${settingKey}-temporary-chip`} />
    </Box>
  );
}

function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

type TemporarySettingControlsProps = {
  settingKey: SettingKey;
  state: TemporaryState;
  /** The staged value. */
  value: unknown;
  /** The staged value differs from the saved one. */
  valueEdited: boolean;
  hold: Hold;
  disabled: boolean;
  onHoldChange: (hold: Hold) => void;
  /** Stages the previous value; the SaveBar saves it. */
  onGoBack: () => void;
};

/** How long a staged value lasts, or the end of the temporary value already in place. Renders nothing otherwise. */
export function TemporarySettingControls(props: TemporarySettingControlsProps) {
  const { state, valueEdited, hold, onHoldChange } = props;
  const nothingToGoBack = hold?.kind === 'goBack' && !state.active;
  const resetHold = useEffectEvent(() => onHoldChange(null));
  // The job or another admin ended the temporary value first, so the staged "go back" has nothing left to do.
  useEffect(() => {
    if (nothingToGoBack) resetHold();
  }, [nothingToGoBack]);

  const choosing = hold?.kind !== 'goBack' && (valueEdited || isHoldStaged(hold, state));
  if (choosing) return <HoldPicker {...props} />;
  return state.active ? <ActiveTemporaryLine {...props} active={state.active} /> : null;
}

function HoldPicker({ settingKey, state, value, hold, disabled, onHoldChange }: TemporarySettingControlsProps) {
  const now = useClock();
  const messageId = useId();
  const testId = `admin-setting-${settingKey}`;
  const temporary = isTemporaryHold(hold);
  const endsAt = holdEndsAt(hold, now);
  const error = holdError(settingKey, { value, hold, goesBackTo: state.goesBackTo }, now);

  // The SaveBar keeps the reason computed at the last edit, so stage again when time alone changes it.
  const restage = useEffectEvent(() => onHoldChange(hold));
  useEffect(() => restage(), [error]);

  const pickDuration = (kind: '24h' | '7d' | 'custom') => {
    if (kind !== 'custom') onHoldChange({ kind });
    else if (hold?.kind !== 'custom') onHoldChange({ kind, at: toLocalInputValue(endsAt ?? now) });
  };

  return (
    <Stack
      component="fieldset"
      disabled={disabled}
      aria-describedby={temporary ? messageId : undefined}
      sx={{ gap: 1, border: 0, p: 0, m: 0, minWidth: 0, '& [role="group"] button': { height: TOUCH_TARGET_HEIGHT } }}
    >
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
        How long
      </Typography>
      <SegmentedControl
        aria-label="How long"
        data-testid={`${testId}-how-long`}
        options={HOW_LONG_OPTIONS}
        value={temporary ? 'temporary' : 'keep'}
        onChange={next => {
          if (next === 'keep') onHoldChange({ kind: 'keep' });
          else if (!temporary) onHoldChange({ kind: '24h' });
        }}
      />
      {temporary && (
        <SegmentedControl
          aria-label="Duration"
          data-testid={`${testId}-duration`}
          options={DURATION_OPTIONS}
          value={hold.kind}
          onChange={pickDuration}
        />
      )}
      {hold?.kind === 'custom' && (
        <Input
          type="datetime-local"
          value={hold.at}
          error={Boolean(error)}
          disabled={disabled}
          onChange={event => onHoldChange({ kind: 'custom', at: event.target.value })}
          sx={{ maxWidth: '27.5rem' }}
          slotProps={{
            input: {
              'aria-label': 'Goes back at',
              'aria-describedby': messageId,
              'aria-invalid': Boolean(error),
              'data-testid': `${testId}-goes-back-at`,
              min: toLocalInputValue(new Date(now.getTime() + TEMPORARY_SETTING_MIN_MS)),
              max: toLocalInputValue(new Date(now.getTime() + TEMPORARY_SETTING_MAX_MS)),
            },
          }}
        />
      )}
      {/* Mounted before it has text, so the line and any error are announced. */}
      <Box
        id={messageId}
        role="status"
        data-testid={`${testId}-goes-back-line`}
        // An empty line takes no space from the stack's gap.
        sx={{ '&:empty': { mt: -1 } }}
      >
        {temporary && error && (
          <Typography level="body-xs" sx={{ color: 'admin.danger' }}>
            {error}
          </Typography>
        )}
        {temporary && !error && endsAt && (
          <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
            Goes back to <strong>{formatGoesBackTo(state.goesBackTo)}</strong> on {formatEnd(endsAt)} (your time).
          </Typography>
        )}
      </Box>
    </Stack>
  );
}

function ActiveTemporaryLine({
  settingKey,
  state: { goesBackTo },
  active,
  disabled,
  onHoldChange,
  onGoBack,
}: TemporarySettingControlsProps & { active: NonNullable<TemporaryState['active']> }) {
  const now = useClock();
  const testId = `admin-setting-${settingKey}`;
  const previous = formatGoesBackTo(goesBackTo);

  if (isOverdue(active, now)) {
    return (
      <Typography
        role="alert"
        level="body-xs"
        data-testid={`${testId}-go-back-failed`}
        sx={{
          alignSelf: 'flex-start',
          px: 1.25,
          py: 0.75,
          borderRadius: 'md',
          fontWeight: 500,
          color: 'admin.status.bad.foreground',
          bgcolor: 'admin.status.bad.background',
        }}
      >
        This should have gone back to {previous} on {formatEndShort(active.endsAt)}, but it didn&apos;t. Set it by hand.
      </Typography>
    );
  }

  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
      <Typography level="body-sm" sx={{ color: 'admin.ink' }} data-testid={`${testId}-active-line`}>
        <strong>{formatSettingValue(active.value)}</strong> until {formatEnd(active.endsAt)}, then back to{' '}
        <strong>{previous}</strong>.{' '}
        <Box component="span" sx={{ color: 'admin.inkMuted' }}>
          Set by {active.setBy.name}.
        </Box>
      </Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, '& > button': { height: TOUCH_TARGET_HEIGHT } }}>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={disabled}
          onClick={() => onHoldChange({ kind: 'custom', at: toLocalInputValue(active.endsAt) })}
          data-testid={`${testId}-change-end-btn`}
        >
          Change end time
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={disabled}
          onClick={onGoBack}
          data-testid={`${testId}-go-back-btn`}
        >
          Go back to {previous} now
        </Button>
      </Box>
    </Box>
  );
}
