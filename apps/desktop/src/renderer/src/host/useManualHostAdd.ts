import { useEffect, useState } from 'react';
import type { ManualHostAddState } from '@shared/hostConnection';

/**
 * The typed-host add as main has it: the current state on subscribe, then every change. Main owns
 * the add, so this page can close and reopen mid-test and still show the real outcome. Null until
 * the first state arrives.
 */
export function useManualHostAdd(): ManualHostAddState | null {
  const [state, setState] = useState<ManualHostAddState | null>(null);
  useEffect(() => window.b4m.host.onManualSshHostAdd(setState), []);
  return state;
}
