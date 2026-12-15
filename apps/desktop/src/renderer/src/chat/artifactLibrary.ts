import type { ChatArtifactOrigin, ChatArtifactSortBy, ChatArtifactSource, ChatArtifactView } from '@shared/chat';
import { TYPE_LABEL } from './ArtifactCard';

export type ArtifactOriginFilter = 'all' | ChatArtifactOrigin;

export const ARTIFACT_ORIGINS: readonly { value: ArtifactOriginFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'desktop', label: 'Desktop' },
  { value: 'web', label: 'Web' },
];

export { ARTIFACT_FILTER_TYPES } from '@shared/chat';

export const ARTIFACT_SORTS: readonly { value: ChatArtifactSortBy; label: string }[] = [
  { value: 'updatedAt', label: 'Last updated' },
  { value: 'createdAt', label: 'Newest' },
  { value: 'title', label: 'Title A-Z' },
  { value: 'type', label: 'Type' },
];

export function typeLabel(type: string): string {
  return TYPE_LABEL[type] ?? type;
}

/** "Dec 11" in the current year, "Dec 5, 2025" otherwise: the web library's date format. */
export function formatArtifactDate(iso: string, now: Date = new Date()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const date = new Date(time);
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** Where the artifact was made, in the web library's words. A deleted or withheld source is not named. */
export function sourceLine(source: ChatArtifactSource | null | undefined): string {
  if (!source) return 'From API';
  if (!source.exists) return `From a deleted ${source.kind}`;
  if (source.name === null) return `From a ${source.kind}`;
  return `From ${source.name || `Untitled ${source.kind}`} ${source.kind}`;
}

export function originLabel(origin: ChatArtifactOrigin): string {
  return origin === 'desktop' ? 'Desktop' : 'Web';
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Compact age for a card or a version row: "now", "5m", "2h", "3d", "2w", then a short date. */
export function relativeDate(iso: string, now: Date = new Date()): string {
  if (!iso) return '';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const elapsed = Math.max(0, now.getTime() - time);
  if (elapsed < MINUTE) return 'now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d`;
  if (elapsed < 5 * 7 * DAY) return `${Math.floor(elapsed / (7 * DAY))}w`;
  const date = new Date(time);
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

const FILE_EXTENSION: Record<string, string> = {
  html: 'html',
  svg: 'svg',
  mermaid: 'mmd',
  react: 'jsx',
  recharts: 'jsx',
  python: 'py',
  code: 'txt',
};

/**
 * An artifact body as a file the composer can attach. Sent as text so a model reads the source,
 * whatever the type; the extension keeps what it is legible.
 */
export function artifactAttachment(artifact: Pick<ChatArtifactView, 'title' | 'type' | 'content'>): {
  name: string;
  mediaType: string;
  data: Uint8Array;
} {
  const stem =
    artifact.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'artifact';
  return {
    name: `${stem}.${FILE_EXTENSION[artifact.type] ?? 'txt'}`,
    mediaType: 'text/plain',
    data: new TextEncoder().encode(artifact.content),
  };
}

/** FNV-1a: spreads short, similar ids far apart where a character sum would cluster them. */
function hash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const AVATAR_HUES = 24;

/**
 * The avatar's fill and letter colour. Keyed on the id, not the title, so renaming an artifact on
 * the web does not recolour its row. Each mode gets its own lightness pair - a pale tint with a
 * dark letter in light mode, a deep tint with a pale letter in dark - so the initial keeps its
 * contrast whichever hue comes up.
 */
export function avatarColors(id: string, mode: 'light' | 'dark'): { background: string; color: string } {
  const hue = (hash32(id) % AVATAR_HUES) * (360 / AVATAR_HUES);
  return mode === 'dark'
    ? { background: `hsl(${hue} 38% 28%)`, color: `hsl(${hue} 80% 88%)` }
    : { background: `hsl(${hue} 72% 90%)`, color: `hsl(${hue} 58% 28%)` };
}

export function initialOf(title: string): string {
  const first = title.trim().codePointAt(0);
  return first === undefined ? '?' : String.fromCodePoint(first).toUpperCase();
}
