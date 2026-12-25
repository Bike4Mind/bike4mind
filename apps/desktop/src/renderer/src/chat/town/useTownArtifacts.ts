import { useEffect, useState } from 'react';
import type { ChatArtifactSummary } from '@shared/chat';
import { TOWN_MAX_ARTIFACTS } from '@shared/town';
import type { ArtifactsApi } from '../rail/useArtifactsFeed';

/** Agents make artifacts while the user watches, and nothing announces one. */
export const TOWN_ARTIFACTS_REFRESH_MS = 60_000;

const NONE: ChatArtifactSummary[] = [];

/**
 * The account's most recent artifacts: read when the Town comes on screen, then every so often while
 * it stays there. A failed read keeps the last list. `account` is null when signed out.
 */
export function useTownArtifacts(
  account: string | null,
  onScreen: boolean,
  api: Pick<ArtifactsApi, 'listArtifacts'>
): ChatArtifactSummary[] {
  const [read, setRead] = useState<{ account: string; artifacts: ChatArtifactSummary[] } | null>(null);
  // Signing out drops the list, so signing back in never shows it before a fresh read.
  if (read && read.account !== account) setRead(null);
  useEffect(() => {
    if (!onScreen || account === null) return;
    let live = true;
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      api.listArtifacts({ offset: 0, limit: TOWN_MAX_ARTIFACTS, sortBy: 'updatedAt', sortOrder: 'desc' }).then(
        result => {
          if (live && !result.error) setRead({ account, artifacts: result.artifacts });
        },
        () => undefined
      );
    };
    refresh();
    const timer = setInterval(refresh, TOWN_ARTIFACTS_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [account, onScreen, api]);
  return read && read.account === account ? read.artifacts : NONE;
}
