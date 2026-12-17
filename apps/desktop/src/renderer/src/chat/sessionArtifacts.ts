import type { ChatArtifact, ChatMessage } from '@shared/chat';
import { isWebMirroredId } from '@shared/claudeImport';

export { paneDocument } from '@shared/artifactPaneDocument';

/** One version of an artifact, as one reply in the conversation carried it. */
export interface ArtifactVersion {
  artifact: ChatArtifact;
  /** ISO time of the message that carried this version. */
  createdAt: string;
  /** 1-based, in transcript order. */
  number: number;
  /** Carried by a reply synced from the web, which publishes on its own side (no Share here). */
  mirrored: boolean;
}

/** One artifact in the open conversation, at its latest version. */
export interface SessionArtifact {
  /** The model's identifier when it gave one, so an update replaces its earlier version here. */
  key: string;
  artifact: ChatArtifact;
  /** ISO time of the message that carried this version. */
  updatedAt: string;
  /** Every finished version under this key, oldest first; the last is `artifact`. */
  versions: ArtifactVersion[];
}

/** Every artifact the conversation's replies carry, one row per artifact, most recently updated first. */
export function sessionArtifacts(messages: readonly ChatMessage[]): SessionArtifact[] {
  const latest = new Map<string, SessionArtifact & { order: number }>();
  let order = 0;
  for (const message of messages) {
    const mirrored = !!message.web || isWebMirroredId(message.id);
    for (const artifact of message.artifacts ?? []) {
      // A synced web reply's artifact still being written has no body yet; the last finished one stays.
      if (artifact.writing) continue;
      const key = artifact.identifier || artifact.id;
      const earlier = latest.get(key)?.versions ?? [];
      const version = { artifact, createdAt: message.createdAt, number: earlier.length + 1, mirrored };
      latest.delete(key);
      latest.set(key, {
        key,
        artifact,
        updatedAt: message.createdAt,
        versions: [...earlier, version],
        order: order++,
      });
    }
  }
  return [...latest.values()]
    .sort((a, b) => {
      const byTime = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
      return byTime || b.order - a.order;
    })
    .map(({ key, artifact, updatedAt, versions }) => ({ key, artifact, updatedAt, versions }));
}

/** Where each artifact id sits among its key's versions, for labelling a card `v{n}`. */
export function artifactVersionIndex(
  rows: readonly SessionArtifact[]
): Map<string, { key: string; number: number; count: number }> {
  const index = new Map<string, { key: string; number: number; count: number }>();
  for (const row of rows) {
    for (const version of row.versions) {
      index.set(version.artifact.id, { key: row.key, number: version.number, count: row.versions.length });
    }
  }
  return index;
}

/** When the row was last updated: the time today, the date otherwise. */
export function updatedLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}
