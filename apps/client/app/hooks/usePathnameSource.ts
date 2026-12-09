import { useSyncExternalStore } from 'react';

/** The slice of the router's history read by code mounted above the router, so client-side navigation re-renders it. */
export interface PathnameSource {
  location: { pathname: string };
  subscribe(listener: () => void): () => void;
}

const noSubscribe = () => () => {};
const windowPathname = () => (typeof window !== 'undefined' ? window.location.pathname : '');

/** The current pathname for code mounted above the router; without a history it reads window.location per render. */
export function usePathnameSource(history?: PathnameSource): string {
  return useSyncExternalStore(
    history ? history.subscribe : noSubscribe,
    history ? () => history.location.pathname : windowPathname,
    () => ''
  );
}
