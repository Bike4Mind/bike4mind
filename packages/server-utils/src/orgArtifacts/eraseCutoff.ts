import { ORG_ARTIFACT_RESTORE_DAYS } from '@bike4mind/common';

const DAY_MS = 86_400_000;

/** A copy deleted before this can no longer be restored. Kept apart so the clean-up does not load the HTML cleaner. */
export const orgArtifactEraseCutoff = (now = new Date()) =>
  new Date(now.getTime() - ORG_ARTIFACT_RESTORE_DAYS * DAY_MS);
