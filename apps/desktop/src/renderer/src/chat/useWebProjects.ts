import { useEffect, useState } from 'react';
import type { WebProjectsState } from '@shared/webProjects';

const OFF: WebProjectsState = { status: 'off' };

/** The account's Bike4Mind projects as main lists them (main/chat/ProjectCatalog.ts), kept current. */
export function useWebProjects(enabled: boolean): WebProjectsState {
  const [state, setState] = useState<WebProjectsState>(OFF);
  useEffect(() => {
    if (!enabled) {
      setState(OFF);
      return;
    }
    const api = window.b4m.webProjects;
    let live = true;
    const unsubscribe = api.onStateChanged(next => {
      if (live) setState(next);
    });
    void api
      .getState()
      .then(current => {
        if (!live) return;
        setState(current);
        // Sync on but nothing listed yet (sync just turned on, or the first pass is still to come).
        if (current.status === 'off') void api.refresh();
      })
      .catch((error: unknown) => console.error('Could not read the projects list', error));
    return () => {
      live = false;
      unsubscribe();
    };
  }, [enabled]);
  return state;
}

const DONT_ASK_KEY = 'b4m.projects.dontAskShare';

function readDontAsk(): Set<string> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(DONT_ASK_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : []);
  } catch {
    return new Set();
  }
}

/**
 * "Don't ask again for {project}" on the share confirm: per project, on this device only, never
 * synced. Keyed by project id, which is unique across accounts.
 */
export function shareConfirmSkipped(projectId: string): boolean {
  return readDontAsk().has(projectId);
}

export function skipShareConfirm(projectId: string): void {
  const next = readDontAsk();
  next.add(projectId);
  try {
    window.localStorage.setItem(DONT_ASK_KEY, JSON.stringify([...next]));
  } catch {
    // Kept for nothing: the confirm shows again next time, which is the safe side.
  }
}
