import { useEffect, useRef } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Sheet from '@mui/joy/Sheet';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { keyframes } from '@mui/system';
import { CONTROL_HEIGHT } from '../themeComponents';
import {
  dictationProblemColor,
  dictationProblemText,
  dictationSettingsLabel,
  formatElapsed,
  nearDictationCap,
  type DictationPlatform,
  type DictationProblem,
} from './dictation';
import type { DictationState } from './useDictation';
import { CheckIcon, CloseIcon, MicIcon, RecordIcon, WarningIcon } from './icons';

const pulse = keyframes({ '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.4 } });

/** The mic's label, which is also what a screen reader hears it will do. */
export function micLabel({ signedIn, online }: { signedIn: boolean; online: boolean }): string {
  if (!online) return 'Dictation needs an internet connection';
  return signedIn ? 'Dictate' : 'Sign in to dictate';
}

function RecordingPill({
  seconds,
  onInsert,
  onCancel,
}: {
  seconds: number;
  onInsert: () => void;
  onCancel: () => void;
}) {
  const insertRef = useRef<HTMLButtonElement | null>(null);
  // Keyboard users who started with Enter or Space land on the control that finishes the recording.
  useEffect(() => insertRef.current?.focus(), []);
  const time = formatElapsed(seconds);
  return (
    <Sheet
      variant="soft"
      color="danger"
      role="status"
      aria-label={`Recording, ${time}`}
      data-testid="dictation-recording-pill"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.5,
        height: CONTROL_HEIGHT.sm,
        pl: 1,
        borderRadius: 'sm',
      }}
    >
      <Box
        component="span"
        sx={{
          display: 'inline-flex',
          color: 'danger.plainColor',
          '@media (prefers-reduced-motion: no-preference)': { animation: `${pulse} 1s ease-in-out infinite` },
        }}
      >
        <RecordIcon />
      </Box>
      <Typography
        level="body-sm"
        textColor={nearDictationCap(seconds) ? 'warning.plainColor' : 'inherit'}
        sx={{ fontVariantNumeric: 'tabular-nums' }}
        data-testid="dictation-elapsed"
      >
        {time}
      </Typography>
      <Tooltip title="Insert text" size="sm" variant="soft" placement="top">
        <IconButton
          ref={insertRef}
          size="sm"
          variant="plain"
          color="danger"
          onClick={onInsert}
          aria-label="Insert text"
          data-testid="dictation-insert-btn"
        >
          <CheckIcon />
        </IconButton>
      </Tooltip>
      <Tooltip title="Cancel (Esc)" size="sm" variant="soft" placement="top">
        <IconButton
          size="sm"
          variant="plain"
          color="danger"
          onClick={onCancel}
          aria-label="Cancel dictation"
          data-testid="dictation-cancel-btn"
        >
          <CloseIcon />
        </IconButton>
      </Tooltip>
    </Sheet>
  );
}

/**
 * The composer's mic: the idle button, the recording pill that replaces it in place, and the
 * transcribing pill. Errors are not here; they take the blocked-reason slot (DictationAlert).
 */
export function DictationButton({
  state,
  signedIn,
  online,
  disabled,
  onStart,
  onInsert,
  onCancel,
}: {
  state: DictationState;
  signedIn: boolean;
  online: boolean;
  disabled: boolean;
  onStart: () => void;
  onInsert: () => void;
  onCancel: () => void;
}) {
  if (state.kind === 'recording') {
    return <RecordingPill seconds={state.seconds} onInsert={onInsert} onCancel={onCancel} />;
  }
  if (state.kind === 'transcribing') {
    return (
      <Sheet
        variant="soft"
        color="neutral"
        role="status"
        data-testid="dictation-transcribing-pill"
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 1,
          height: CONTROL_HEIGHT.sm,
          px: 1,
          borderRadius: 'sm',
        }}
      >
        <CircularProgress size="sm" sx={{ '--CircularProgress-size': '1rem' }} />
        <Typography level="body-sm" textColor="inherit">
          Transcribing...
        </Typography>
      </Sheet>
    );
  }
  const label = micLabel({ signedIn, online });
  return (
    <Tooltip title={disabled ? undefined : label} size="sm" variant="soft" placement="top">
      {/* Wrapped so the tooltip still has an element to hang off while the button is disabled. */}
      <Box component="span" sx={{ display: 'inline-flex' }}>
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          disabled={disabled || !online}
          onClick={onStart}
          aria-label={label}
          data-testid="dictation-mic-btn"
        >
          <MicIcon />
        </IconButton>
      </Box>
    </Tooltip>
  );
}

export function DictationAlert({
  problem,
  platform,
  onDismiss,
  onOpenSettings,
}: {
  problem: DictationProblem;
  platform: DictationPlatform;
  onDismiss: () => void;
  onOpenSettings: () => void;
}) {
  const color = dictationProblemColor(problem);
  const settingsLabel = problem === 'permission-denied' ? dictationSettingsLabel(platform) : null;
  return (
    <Alert
      size="sm"
      variant="soft"
      color={color}
      role="alert"
      startDecorator={<WarningIcon />}
      endDecorator={
        <>
          {settingsLabel && (
            <Button
              size="sm"
              variant="soft"
              color={color}
              onClick={onOpenSettings}
              data-testid="dictation-open-settings-btn"
            >
              {settingsLabel}
            </Button>
          )}
          <IconButton
            size="sm"
            variant="plain"
            color={color}
            onClick={onDismiss}
            aria-label="Dismiss"
            data-testid="dictation-alert-dismiss-btn"
          >
            <CloseIcon />
          </IconButton>
        </>
      }
      data-testid="composer-dictation-alert"
    >
      {dictationProblemText(problem, platform)}
    </Alert>
  );
}
