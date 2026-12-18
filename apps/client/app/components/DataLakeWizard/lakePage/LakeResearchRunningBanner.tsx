import { Alert, CircularProgress } from '@mui/joy';
import { isResearchRunInFlight, type IDataLakeResearchRunDocument } from '@bike4mind/common';

/** Shown while the lake's newest research run is queued or running and not past the stale bound. The runs list arrives newest first. */
export default function LakeResearchRunningBanner({
  runs,
}: {
  runs: readonly IDataLakeResearchRunDocument[] | undefined;
}) {
  const newest = runs?.[0];
  if (!newest || !isResearchRunInFlight(newest)) return null;
  return (
    <Alert
      variant="soft"
      color="primary"
      size="sm"
      startDecorator={<CircularProgress size="sm" />}
      data-testid="lake-research-running-banner"
      sx={{ mx: { xs: 2, sm: 3 }, mt: 1.5, flexShrink: 0 }}
    >
      Research is running. New items show up here when it finishes, usually within a few minutes.
    </Alert>
  );
}
