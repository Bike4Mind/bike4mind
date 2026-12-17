import type { ArtifactVersion, SessionArtifact } from './sessionArtifacts';

/** Which artifact the pane shows: a key in one conversation, pinned to a version or following the latest. */
export interface ArtifactPaneState {
  sessionId: string;
  key: string;
  /** Null follows the latest, so a re-emitted version replaces what is shown. */
  pinnedId: string | null;
}

/** The version `pinnedId` names, or the latest when it is null or no longer among them (a rewind). */
export function shownVersion(entry: SessionArtifact, pinnedId: string | null): ArtifactVersion {
  const latest = entry.versions[entry.versions.length - 1];
  return (pinnedId && entry.versions.find(version => version.artifact.id === pinnedId)) || latest;
}

/** What the pane shows for `state` among the conversation's artifacts, or 'gone' once its key is. */
export function resolveShown(
  state: Pick<ArtifactPaneState, 'key' | 'pinnedId'>,
  rows: readonly SessionArtifact[]
): { entry: SessionArtifact; version: ArtifactVersion } | 'gone' {
  const entry = rows.find(row => row.key === state.key);
  if (!entry || entry.versions.length === 0) return 'gone';
  return { entry, version: shownVersion(entry, state.pinnedId) };
}

/** Opening on the latest version follows it; opening on an older one pins that one. */
export function openAt(
  sessionId: string,
  key: string,
  artifactId: string,
  rows: readonly SessionArtifact[]
): ArtifactPaneState {
  const versions = rows.find(row => row.key === key)?.versions ?? [];
  const latest = versions[versions.length - 1];
  const pinned = versions.some(version => version.artifact.id === artifactId) && latest?.artifact.id !== artifactId;
  return { sessionId, key, pinnedId: pinned ? artifactId : null };
}

/**
 * Focus goes back to what opened the pane or, once that has left the page, to the composer in
 * `column` (the column itself takes no focus).
 */
export function returnFocus(opener: HTMLElement | null, column: HTMLElement | null): void {
  const target = opener?.isConnected
    ? opener
    : column?.querySelector<HTMLElement>('[data-testid="chat-composer-input"]');
  target?.focus();
}
