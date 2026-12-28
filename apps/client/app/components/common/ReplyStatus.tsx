import type { LiveTurnProgress } from '@bike4mind/common';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import { Button, Stack, Typography } from '@mui/joy';
import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';

const InteractiveChaoticLaserBicycleWheel = dynamic(
  () => import('@client/app/components/common/InteractiveChaoticLaserBicycleWheel'),
  { ssr: false }
);

const LONG_RUNNING_THRESHOLD_S = 30;
const LONG_WAIT_HINT = 'Hard requests can take several minutes.';

const stalledHint = ({ autoRetry, freeRetry }: StalledReply): string =>
  [
    autoRetry && 'We will try again automatically.',
    // With the same-model retry spent, the server moves on to a fallback model.
    `Retrying now starts this reply over${freeRetry ? ' at no extra charge' : ''}${!autoRetry ? ', and may use another model' : ''}.`,
  ]
    .filter(Boolean)
    .join(' ');

const formatElapsed = (seconds: number): string => {
  if (seconds < 1) return '';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

type StalledReply = NonNullable<LiveTurnProgress['stalled']>;

interface ReplyStatusProps {
  renderSpinnerStatusNull?: boolean;
  status?: string | null;
  createdAt?: Date | string | number;
  /** The user's message for the running quest, shown above the status (e.g. the
   *  transcribed voice turn) so it's clear what's being worked on. */
  userMessage?: string | null;
  /** The model is working but has shown nothing yet; a long wait then explains itself. */
  thinkingSilently?: boolean;
  /** The model stopped responding: a warning and a retry replace the wheel. */
  stalled?: StalledReply;
  onRetry?: () => void;
  isRetrying?: boolean;
}

const ReplyStatus = ({
  renderSpinnerStatusNull = false,
  status,
  createdAt,
  userMessage,
  thinkingSilently = false,
  stalled,
  onRetry,
  isRetrying = false,
}: ReplyStatusProps) => {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Anchored to createdAt - status transitions reseed (never blink to 0) and
  // pausing status clears the interval so we don't tick while invisible.
  useEffect(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    if (!createdAt) {
      setElapsedSeconds(0);
      return;
    }

    const startTime = new Date(createdAt).getTime();
    if (!Number.isFinite(startTime)) {
      setElapsedSeconds(0);
      return;
    }
    const computeElapsed = () => Math.max(0, Math.floor((Date.now() - startTime) / 1000));
    setElapsedSeconds(computeElapsed());

    if (!status) return;

    intervalRef.current = setInterval(() => setElapsedSeconds(computeElapsed()), 1000);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [createdAt, status]);

  const shouldRenderSpinner = status !== null || renderSpinnerStatusNull;
  const isLongWait = thinkingSilently && elapsedSeconds >= LONG_RUNNING_THRESHOLD_S;
  const hint = stalled ? stalledHint(stalled) : isLongWait ? LONG_WAIT_HINT : null;

  const trimmedUserMessage = userMessage?.trim();

  return (
    <Stack
      className="reply-status-container"
      sx={{
        display: 'flex',
        gap: 1,
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'white',
      }}
    >
      {trimmedUserMessage && (
        <Typography
          data-testid="reply-status-user-message"
          sx={{ color: 'text.tertiary', fontStyle: 'italic', textAlign: 'center', maxWidth: '32rem' }}
          level="body-sm"
        >
          “{trimmedUserMessage}”
        </Typography>
      )}
      <Stack
        sx={{
          display: 'flex',
          gap: 2,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          flexWrap: 'wrap',
        }}
      >
        {stalled ? (
          <WarningAmberIcon data-testid="reply-status-stalled-icon" sx={{ color: 'warning.400', fontSize: '2rem' }} />
        ) : (
          shouldRenderSpinner && <InteractiveChaoticLaserBicycleWheel />
        )}
        {status && (
          <Typography
            component="div"
            className="reply-status-text"
            data-testid="reply-status-text"
            // Unitless line-height so the nested elapsed time gets a proportional line box too.
            sx={{ color: 'text.primary50', lineHeight: 1.5, fontSize: '1rem', textAlign: 'center' }}
            level="body-lg"
          >
            <span role="status" data-testid="reply-status-label">
              {status}
            </span>
            {elapsedSeconds > 0 && (
              // Hidden from screen readers, which would otherwise meet a number that changes every second.
              <Typography
                component="span"
                aria-hidden
                data-testid="reply-status-elapsed"
                sx={{ color: 'neutral.400', fontSize: '0.875rem', fontVariantNumeric: 'tabular-nums' }}
              >
                {` \u00b7 ${formatElapsed(elapsedSeconds)}`}
              </Typography>
            )}
          </Typography>
        )}
      </Stack>
      {status && hint && (
        <Typography
          data-testid="reply-status-hint"
          level="body-sm"
          sx={{ color: 'text.tertiary', textAlign: 'center', maxWidth: '32rem', px: 2 }}
        >
          {hint}
        </Typography>
      )}
      {stalled && onRetry && (
        <Button
          data-testid="reply-status-retry-btn"
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={isRetrying}
          onClick={onRetry}
        >
          {isRetrying ? 'Retrying...' : 'Retry now'}
        </Button>
      )}
    </Stack>
  );
};

export default ReplyStatus;
