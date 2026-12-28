import { Stack, Typography } from '@mui/joy';
import dynamic from 'next/dynamic';
import { useEffect, useRef, useState } from 'react';

const InteractiveChaoticLaserBicycleWheel = dynamic(
  () => import('@client/app/components/common/InteractiveChaoticLaserBicycleWheel'),
  { ssr: false }
);

const LONG_RUNNING_THRESHOLD_S = 30;
const STILL_THINKING_STATUS = 'Still thinking. Hard requests can take several minutes.';

const formatElapsed = (seconds: number): string => {
  if (seconds < 1) return '';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

interface ReplyStatusProps {
  renderSpinnerStatusNull?: boolean;
  status?: string | null;
  createdAt?: Date | string | number;
  /** The user's message for the running quest, shown above the status (e.g. the
   *  transcribed voice turn) so it's clear what's being worked on. */
  userMessage?: string | null;
  /** The model is working but has shown nothing yet; a long wait then explains itself. */
  thinkingSilently?: boolean;
}

const ReplyStatus = ({
  renderSpinnerStatusNull = false,
  status,
  createdAt,
  userMessage,
  thinkingSilently = false,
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
  const isLongRunning = elapsedSeconds >= LONG_RUNNING_THRESHOLD_S;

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
        {shouldRenderSpinner && <InteractiveChaoticLaserBicycleWheel />}
        {status && (
          <Typography
            className="reply-status-text"
            data-testid="reply-status-text"
            // Unitless line-height so the nested 14px elapsed badge gets a proportional
            // line box too. A percentage here resolves against this element's own
            // font-size, which meant zero leading and wrapped lines colliding.
            sx={{ color: 'text.primary50', lineHeight: 1.5, fontSize: '16px', textAlign: 'center' }}
            level="body-lg"
          >
            {thinkingSilently && isLongRunning ? STILL_THINKING_STATUS : status}
            {elapsedSeconds > 0 && (
              <Typography
                component="span"
                data-testid="reply-status-elapsed"
                sx={{
                  ml: 1,
                  color: isLongRunning ? 'warning.400' : 'neutral.400',
                  fontSize: '14px',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                ({formatElapsed(elapsedSeconds)})
              </Typography>
            )}
          </Typography>
        )}
      </Stack>
    </Stack>
  );
};

export default ReplyStatus;
