import { useEffect, useState } from 'react';
import { Tooltip, Typography } from '@mui/joy';
import { formatUtc } from '../shared';

/** "Scheduled in 3 days" for a time ahead; a time already passed reads as pending. */
function scheduledLabel(date: Date, now: number): string {
  const seconds = Math.round((date.getTime() - now) / 1000);
  if (seconds <= 0) return 'Scheduled run pending';
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (seconds < 3600) return `Scheduled ${formatter.format(Math.max(1, Math.round(seconds / 60)), 'minute')}`;
  if (seconds < 86400) return `Scheduled ${formatter.format(Math.round(seconds / 3600), 'hour')}`;
  return `Scheduled ${formatter.format(Math.round(seconds / 86400), 'day')}`;
}

/** The next scheduled run beside the run control; nothing for a scan that only runs by hand. */
export function ScheduledRun({
  at,
  unavailable,
  testId,
  level = 'body-md',
}: {
  at: string | null;
  unavailable?: boolean;
  testId: string;
  level?: 'body-md' | 'body-sm';
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  if (unavailable) {
    return (
      <Typography level={level} sx={{ color: 'admin.inkMuted' }} data-testid={testId}>
        Schedule unavailable
      </Typography>
    );
  }
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return null;
  return (
    <Tooltip title={formatUtc(date)}>
      <Typography
        component="time"
        dateTime={date.toISOString()}
        tabIndex={0}
        level={level}
        sx={{ color: 'admin.inkMuted' }}
        data-testid={testId}
      >
        {scheduledLabel(date, now)}
      </Typography>
    </Tooltip>
  );
}
