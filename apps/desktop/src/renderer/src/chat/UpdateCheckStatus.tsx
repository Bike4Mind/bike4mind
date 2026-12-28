import Box from '@mui/joy/Box';
import Chip from '@mui/joy/Chip';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { keyframes } from '@mui/system';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UpdateCheckReply, UpdateState } from '@shared/update';
import { create } from 'zustand';

/**
 * A check against a fast feed settles in a few hundred ms, which reads as a flicker or, when the
 * status does not change (an offer already on screen), as nothing at all. The sweep runs at least
 * this long so a press always visibly does something.
 */
export const MIN_SCAN_MS = 1400;
/** How long the outcome chip stays before the row settles back to its timestamp. */
export const OUTCOME_HOLD_MS = 4000;

export type CheckOutcome =
  | { kind: 'up-to-date' }
  | { kind: 'found'; version: string }
  | { kind: 'unreachable' }
  /** The check ran, but an update was already on offer: the version shown did not change. */
  | { kind: 'unchanged'; version: string };

export type CheckRun = { phase: 'idle' } | { phase: 'scanning' } | { phase: 'settled'; outcome: CheckOutcome };

// The rail can open About before the page mounts. About consumes the request so the same
// check flow owns both the in-progress display and the result.
export const useUpdateCheckRequest = create<{ pending: boolean }>(() => ({ pending: false }));

export function requestUpdateCheck(): void {
  useUpdateCheckRequest.setState({ pending: true });
}

export function takeUpdateCheckRequest(): boolean {
  if (!useUpdateCheckRequest.getState().pending) return false;
  useUpdateCheckRequest.setState({ pending: false });
  return true;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function outcomeOf({ result, state: after }: UpdateCheckReply, before: UpdateState): CheckOutcome {
  // Checked first: a failed check keeps any offer in state, so the state cannot tell it apart
  // from a check that found the same version again.
  if (result === 'unreachable') return { kind: 'unreachable' };
  if (after.status === 'available' && after.version) {
    return before.status === 'available' && before.version === after.version
      ? { kind: 'unchanged', version: after.version }
      : { kind: 'found', version: after.version };
  }
  if (after.status === 'unreachable') return { kind: 'unreachable' };
  return { kind: 'up-to-date' };
}

/**
 * Drives one user-pressed check: scanning until main's check settles (and at least
 * MIN_SCAN_MS), then the outcome for OUTCOME_HOLD_MS. A check started by main's timer shows as
 * scanning too, through `state.status === 'checking'`, but never earns an outcome chip.
 */
export function useCheckRun(
  state: UpdateState,
  check: () => Promise<UpdateCheckReply>
): { run: CheckRun; start: () => void } {
  const [run, setRun] = useState<CheckRun>({ phase: 'idle' });
  const latest = useRef(state);
  latest.current = state;
  const alive = useRef(true);
  const checking = useRef(false);
  // Set on mount too, not only in the initializer: StrictMode unmounts and remounts once, and a
  // flag left false by that first cleanup would strand every check in 'scanning'.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (run.phase !== 'settled') return;
    const timer = setTimeout(() => setRun({ phase: 'idle' }), OUTCOME_HOLD_MS);
    return () => clearTimeout(timer);
  }, [run]);

  const start = useCallback(() => {
    if (checking.current) return;
    checking.current = true;
    const before = latest.current;
    setRun({ phase: 'scanning' });
    void (async () => {
      const minimumScan = wait(MIN_SCAN_MS);
      let next: CheckRun;
      try {
        const reply = await check();
        next = reply.result === 'skipped' ? { phase: 'idle' } : { phase: 'settled', outcome: outcomeOf(reply, before) };
      } catch (error) {
        console.error('Could not check for updates', error);
        next = { phase: 'settled', outcome: { kind: 'unreachable' } };
      }
      await minimumScan;
      checking.current = false;
      if (alive.current) setRun(next);
    })();
  }, [check]);

  const scanning = run.phase === 'scanning' || state.status === 'checking';
  return { run: scanning && run.phase !== 'scanning' ? { phase: 'scanning' } : run, start };
}

const sweep = keyframes({ from: { transform: 'rotate(0deg)' }, to: { transform: 'rotate(360deg)' } });
const ping = keyframes({
  '0%': { transform: 'scale(0.25)', opacity: 0.9 },
  '100%': { transform: 'scale(1)', opacity: 0 },
});
const draw = keyframes({ from: { strokeDashoffset: 14 }, to: { strokeDashoffset: 0 } });
const blip = keyframes({
  '0%': { transform: 'scale(0)' },
  '60%': { transform: 'scale(1.5)' },
  '100%': { transform: 'scale(1)' },
});
const wobble = keyframes({
  '0%, 100%': { transform: 'translateX(0)' },
  '20%, 60%': { transform: 'translateX(-2px)' },
  '40%, 80%': { transform: 'translateX(2px)' },
});
const rollIn = keyframes({
  from: { transform: 'translateY(70%)', opacity: 0 },
  to: { transform: 'translateY(0)', opacity: 1 },
});
const popIn = keyframes({
  '0%': { transform: 'scale(0.6)', opacity: 0 },
  '70%': { transform: 'scale(1.06)', opacity: 1 },
  '100%': { transform: 'scale(1)', opacity: 1 },
});

const NO_MOTION = { '@media (prefers-reduced-motion: reduce)': { animation: 'none' } };

type RadarTone = 'scanning' | CheckOutcome['kind'];

const TONE_COLOR: Record<RadarTone, string> = {
  scanning: 'var(--joy-palette-primary-400)',
  'up-to-date': 'var(--joy-palette-success-400)',
  found: 'var(--joy-palette-primary-400)',
  unchanged: 'var(--joy-palette-primary-400)',
  unreachable: 'var(--joy-palette-warning-400)',
};

/**
 * A tiny sonar: a sweep and an outward ping while scanning, then the scope resolves into what
 * the check found - a tick drawn in, a blip, or a shaken dashed ring for a feed that did not answer.
 */
export function RadarPing({ tone }: { tone: RadarTone }) {
  const color = TONE_COLOR[tone];
  const scanning = tone === 'scanning';
  const origin = { transformOrigin: '8px 8px', transformBox: 'view-box' } as const;
  return (
    <Box
      component="svg"
      viewBox="0 0 16 16"
      aria-hidden
      data-testid="update-radar"
      data-tone={tone}
      sx={{
        width: '1rem',
        height: '1rem',
        flexShrink: 0,
        color,
        overflow: 'visible',
        ...(tone === 'unreachable' && { animation: `${wobble} 420ms ease-in-out`, ...NO_MOTION }),
      }}
    >
      <defs>
        <linearGradient id="update-radar-sweep" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="currentColor" stopOpacity="0" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0.55" />
        </linearGradient>
      </defs>
      <circle
        cx="8"
        cy="8"
        r="7"
        fill="none"
        stroke="currentColor"
        strokeOpacity={scanning ? 0.35 : 0.6}
        strokeWidth="1"
        strokeDasharray={tone === 'unreachable' ? '2 2' : undefined}
      />
      {scanning && (
        <>
          <Box
            component="circle"
            cx="8"
            cy="8"
            r="7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            sx={{ ...origin, animation: `${ping} 1.4s ease-out infinite`, ...NO_MOTION }}
          />
          <Box
            component="path"
            d="M8 8 L8 1 A7 7 0 0 1 14.06 4.5 Z"
            fill="url(#update-radar-sweep)"
            sx={{ ...origin, animation: `${sweep} 1.1s linear infinite`, ...NO_MOTION }}
          />
          <circle cx="8" cy="8" r="1.25" fill="currentColor" />
        </>
      )}
      {tone === 'up-to-date' && (
        <Box
          component="path"
          d="M4.75 8.25 L7 10.5 L11.25 5.75"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray="14"
          sx={{ animation: `${draw} 360ms ease-out both`, ...NO_MOTION }}
        />
      )}
      {(tone === 'found' || tone === 'unchanged') && (
        <Box
          component="circle"
          cx="10.5"
          cy="5.5"
          r="1.75"
          fill="currentColor"
          sx={{ ...origin, transformOrigin: '10.5px 5.5px', animation: `${blip} 420ms ease-out both`, ...NO_MOTION }}
        />
      )}
      {tone === 'unreachable' && <circle cx="8" cy="8" r="1.25" fill="currentColor" />}
    </Box>
  );
}

function outcomeChip(outcome: CheckOutcome) {
  switch (outcome.kind) {
    case 'up-to-date':
      return { color: 'success', label: "You're on the newest version" } as const;
    case 'found':
      return { color: 'primary', label: `Found version ${outcome.version}` } as const;
    case 'unchanged':
      return { color: 'neutral', label: `Nothing newer than ${outcome.version}` } as const;
    case 'unreachable':
      return { color: 'warning', label: "Couldn't reach the update server" } as const;
  }
}

function lastChecked(at: number | null): string {
  if (at === null) return 'Not checked yet';
  return `Last checked ${new Date(at).toLocaleString()}`;
}

/** The "last checked" line, which narrates a check while it runs and what it found after. */
export function UpdateCheckStatus({ run, checkedAt }: { run: CheckRun; checkedAt: number | null }) {
  const chip = run.phase === 'settled' ? outcomeChip(run.outcome) : null;
  return (
    <Stack
      direction="row"
      spacing={1}
      useFlexGap
      flexWrap="wrap"
      sx={{ alignItems: 'center', minHeight: '1.5rem' }}
      aria-live="polite"
      data-testid="update-check-status"
      data-phase={run.phase}
    >
      {run.phase !== 'idle' && <RadarPing tone={run.phase === 'scanning' ? 'scanning' : run.outcome.kind} />}
      <Box sx={{ overflow: 'hidden' }}>
        {run.phase === 'scanning' ? (
          <Typography level="body-xs" textColor="text.tertiary" data-testid="update-last-checked">
            Asking the update server...
          </Typography>
        ) : (
          // Keyed on the timestamp so a fresh one rolls in rather than silently swapping digits.
          <Typography
            key={checkedAt ?? 'never'}
            level="body-xs"
            textColor="text.tertiary"
            data-testid="update-last-checked"
            sx={{ animation: `${rollIn} 320ms cubic-bezier(0.2, 0.8, 0.2, 1) both`, ...NO_MOTION }}
          >
            {lastChecked(checkedAt)}
          </Typography>
        )}
      </Box>
      {chip && (
        <Chip
          size="sm"
          variant="soft"
          color={chip.color}
          data-testid="update-check-outcome"
          data-outcome={run.phase === 'settled' ? run.outcome.kind : undefined}
          sx={{ animation: `${popIn} 280ms ease-out both`, ...NO_MOTION }}
        >
          {chip.label}
        </Chip>
      )}
    </Stack>
  );
}
