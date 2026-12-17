import { browserPaneMaxWidth } from './browserPaneWidth';

/** Remembered per machine, like the other side panes: window chrome, not part of a conversation. */
const STORAGE_KEY = 'b4m.artifactPane.width';

export const ARTIFACT_PANE_WIDTH = 560;
/** Narrower than this and a rendered page is too cramped to read beside the chat. */
export const ARTIFACT_PANE_MIN_WIDTH = 360;

/** The same ceiling as the browser pane: a share of the window, and never the conversation's minimum. */
export const artifactPaneMaxWidth = browserPaneMaxWidth;

/** True when the room the pane may take is under its minimum, so it covers the chat instead. */
export function isArtifactPaneNarrow(max: number): boolean {
  return max < ARTIFACT_PANE_MIN_WIDTH;
}

/** The maximum wins over the minimum, so a window too small for both still lays out. */
export function clampArtifactPaneWidth(width: number, max = Number.POSITIVE_INFINITY): number {
  const wanted = Number.isFinite(width) ? Math.round(width) : ARTIFACT_PANE_WIDTH;
  return Math.min(max, Math.max(ARTIFACT_PANE_MIN_WIDTH, wanted));
}

export function readArtifactPaneWidth(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === null ? ARTIFACT_PANE_WIDTH : clampArtifactPaneWidth(Number(raw));
  } catch {
    // Storage blocked: the default for this run.
    return ARTIFACT_PANE_WIDTH;
  }
}

export function writeArtifactPaneWidth(width: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(clampArtifactPaneWidth(width)));
  } catch {
    // Kept for this run; losing it next launch beats throwing out of a drag.
  }
}
