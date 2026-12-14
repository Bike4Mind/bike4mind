import { useCallback, useEffect, useState } from 'react';
import { WhatsNewFileSchema, type WhatsNewFile } from '@shared/whatsNew';
import type { WhatsNewLaunchInfo } from '@shared/whatsNewNotes';
import bundledNotes from '@shared/whats-new.json';

type ReportProblem = (message: string) => void;

function reportToDevLog(message: string): void {
  console.warn(message);
  if (typeof window === 'undefined') return;
  window.b4m?.devLog?.reportError?.({ kind: 'error', name: 'WhatsNewBundleError', message });
}

/**
 * The bundled notes, validated. A malformed file (a release script bug) becomes an empty list and
 * a dev-log line rather than a crash: the notes are a nicety, the app is not.
 */
export function parseWhatsNewFile(raw: unknown, report: ReportProblem = reportToDevLog): WhatsNewFile {
  const parsed = WhatsNewFileSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  report(`[whats-new] the bundled release notes are malformed; showing none: ${parsed.error.message}`);
  return { versions: [] };
}

/** Imported rather than fetched so the notes read offline; release builds overwrite the JSON first. */
export const BUNDLED_WHATS_NEW: WhatsNewFile = parseWhatsNewFile(bundledNotes);

export type WhatsNewLaunchState =
  { status: 'loading' } | { status: 'ready'; launch: WhatsNewLaunchInfo } | { status: 'error' };

/** This launch's versions from main, with a retry for the error state. */
export function useWhatsNewLaunch(): { state: WhatsNewLaunchState; retry: () => void } {
  const [state, setState] = useState<WhatsNewLaunchState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    window.b4m.whatsNew.getLaunchInfo().then(
      launch => {
        if (live) setState({ status: 'ready', launch });
      },
      (error: unknown) => {
        console.warn('[whats-new] could not load the launch info', error);
        if (live) setState({ status: 'error' });
      }
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  const retry = useCallback(() => setAttempt(count => count + 1), []);
  return { state, retry };
}

let revealRequested = false;

/**
 * A one-shot ask, from the after-update card, for the What's new section to scroll itself into
 * view when Settings next mounts it. Module state because the route has no param for a spot
 * inside a row, and the request must outlive the card that made it.
 */
export function requestWhatsNewReveal(): void {
  revealRequested = true;
}

export function takeWhatsNewReveal(): boolean {
  const requested = revealRequested;
  revealRequested = false;
  return requested;
}
