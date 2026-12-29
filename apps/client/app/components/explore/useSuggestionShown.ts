import { useEffect, useRef } from 'react';
import { ExploreEvents, type ExploreSuggestionSurface } from '@bike4mind/common';
import { useLogEvent } from '@client/app/hooks/data/analytics';

/** Counts a suggestion shown, once for each time its place opens. Never says which artifact. */
export function useSuggestionShown(surface: ExploreSuggestionSurface, isShown: boolean) {
  const { mutate } = useLogEvent();
  const logged = useRef(false);
  useEffect(() => {
    if (!isShown || logged.current) return;
    logged.current = true;
    mutate({ type: ExploreEvents.EXPLORE_SUGGESTION_SHOWN, metadata: { surface } });
  }, [isShown, mutate, surface]);
}
