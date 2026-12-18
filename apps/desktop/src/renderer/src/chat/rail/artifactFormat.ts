import { formatArtifactDate } from '../artifactLibrary';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Age for the place's rows, cards and footers: `just now`, `5m ago`, `2h ago`, `3d ago`, then
 * `Dec 9` (`Dec 9, 2025` outside the current year). Must stay in step with the web library's
 * wording so the two surfaces read the same.
 */
export function relativeAge(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const elapsed = Math.max(0, now.getTime() - time);
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d ago`;
  return formatArtifactDate(iso, now);
}

/**
 * A live URL short enough for a card: host, the first two path segments, an ellipsis, then the
 * last segment (`app.bike4mind.com/p/u/.../my-slug`). Copy link always copies the full URL.
 */
export function shortLiveUrl(url: string): string {
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    host = parsed.host;
    path = parsed.pathname;
  } catch {
    const match = /^(?:[a-z]+:\/\/)?([^/]*)(.*)$/i.exec(url);
    host = match?.[1] ?? '';
    path = match?.[2] ?? '';
  }
  const segments = path.split('/').filter(Boolean);
  if (segments.length <= 3) return [host, ...segments].join('/');
  return [host, segments[0], segments[1], '\u2026', segments[segments.length - 1]].join('/');
}

export function viewsLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? 'view' : 'views'}`;
}
