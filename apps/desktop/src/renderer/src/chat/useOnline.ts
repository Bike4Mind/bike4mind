import { useSyncExternalStore } from 'react';

const subscribe = (onChange: () => void) => {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
};

/**
 * Whether this machine has a network connection, as Chromium sees it. Reliable when it says
 * offline (no usable interface); "online" can still mean a server that is out of reach, which the
 * send itself reports.
 */
export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    // Static markup has no connection to read; assume online, as the first client render does.
    () => true
  );
}
