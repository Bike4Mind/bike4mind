import { LinearProgress, Stack } from '@mui/joy';
import type { ElevenLabsVoicePlanStatus } from '@bike4mind/common';
import { StatusChip } from '../../shared';

type MeterState = 'neutral' | 'warn' | 'paused';

/** Thresholds describe the cycle in progress, so a past cycle's meter stays neutral. */
export function agentMinutesMeterState(voice: ElevenLabsVoicePlanStatus): MeterState {
  if (!voice.currentCycle) return 'neutral';
  if (voice.minutes.freeVoicePaused) return 'paused';
  if (voice.minutes.overWarn) return 'warn';
  return 'neutral';
}

const METER_COLOR = { neutral: 'neutral', warn: 'warning', paused: 'danger' } as const;

/**
 * The "Agent minutes used" tile's meter and status chips: neutral below the warning threshold,
 * warning at or above it, danger once free voice is paused. Nothing while the plan minutes are unset.
 */
export function AgentMinutesMeter({ voice }: { voice: ElevenLabsVoicePlanStatus }) {
  const { usedMinutes, planMinutes, usedPercent, warnPercent } = voice.minutes;
  if (usedPercent === null) return null;
  const state = agentMinutesMeterState(voice);
  return (
    <Stack gap={0.75} sx={{ pt: 0.5 }}>
      <LinearProgress
        determinate
        value={Math.min(100, usedPercent)}
        color={METER_COLOR[state]}
        variant="soft"
        aria-label="Agent minutes used this cycle"
        aria-valuenow={Math.round(usedMinutes)}
        aria-valuemin={0}
        aria-valuemax={planMinutes}
        data-testid="elevenlabs-agent-minutes-meter"
        data-state={state}
        sx={{ '--LinearProgress-thickness': '0.375rem' }}
      />
      {state === 'warn' && (
        <StatusChip tone="warn" label={`Over ${warnPercent}% of plan`} data-testid="elevenlabs-minutes-warn-chip" />
      )}
      {state === 'paused' && (
        <StatusChip tone="bad" label="Free voice paused" data-testid="elevenlabs-free-paused-chip" />
      )}
    </Stack>
  );
}
