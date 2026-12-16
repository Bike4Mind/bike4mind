import React from 'react';
import { Chip } from '@mui/joy';
import type { ArtifactLiveState } from '@bike4mind/common';
import { PublishAccessBadge } from '@client/app/components/common/PublishAccessBadge';

/** Who can open the live page, or "Not published". Same rule on the list, the grid and the detail header. */
export function ArtifactStatusBadge({
  live,
  'data-testid': testId,
}: {
  live: (Pick<ArtifactLiveState, 'visibility' | 'gateKind'> & { liveCount?: number }) | null;
  'data-testid'?: string;
}) {
  if (!live) {
    return (
      <Chip size="sm" variant="outlined" color="neutral" data-testid={testId} data-access="none">
        Not published
      </Chip>
    );
  }
  // One artifact can be live under several slugs; the badge shows the newest and counts the rest.
  return (
    <PublishAccessBadge
      visibility={live.visibility}
      gateKind={live.gateKind ?? undefined}
      moreCount={Math.max(0, (live.liveCount ?? 1) - 1)}
      data-testid={testId}
    />
  );
}

export default ArtifactStatusBadge;
