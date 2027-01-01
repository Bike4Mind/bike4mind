import { Box, Button, CircularProgress, Link, Typography } from '@mui/joy';
import { Link as RouterLink } from '@tanstack/react-router';

interface Props {
  query: { data?: unknown[]; isError?: boolean; refetch?: () => unknown };
  testIdPrefix: string;
  /** Runs when the empty state's link is followed, so a surrounding dialog can close. */
  onNavigate?: () => void;
  openInNewTab?: boolean;
}

/** What a Space picker shows instead of itself: loading, load failure, or no Spaces. Nothing once there are Spaces. */
export default function SpaceListStatus({ query, testIdPrefix, onNavigate, openInNewTab }: Props) {
  const { data, isError, refetch } = query;

  if (data && data.length > 0) return null;

  if (data) {
    return (
      <Typography level="body-sm" data-testid={`${testIdPrefix}-empty`}>
        You are not in any Space yet.{' '}
        <Link
          component={RouterLink}
          to="/spaces"
          onClick={onNavigate}
          {...(openInNewTab && { target: '_blank', rel: 'noopener' })}
          data-testid={`${testIdPrefix}-empty-link`}
        >
          Go to Spaces
        </Link>
      </Typography>
    );
  }

  if (isError) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
        <Typography level="body-sm" color="danger" data-testid={`${testIdPrefix}-load-error`}>
          Could not load your Spaces.
        </Typography>
        <Button size="sm" variant="outlined" onClick={() => refetch?.()} data-testid={`${testIdPrefix}-load-retry`}>
          Retry
        </Button>
      </Box>
    );
  }

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }} data-testid={`${testIdPrefix}-loading`}>
      <CircularProgress size="sm" />
      <Typography level="body-sm">Loading your Spaces...</Typography>
    </Box>
  );
}
