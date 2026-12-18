import type { ExplorePeriod, ExplorePublisher } from '@bike4mind/common';

const PERIOD_LABELS: Record<ExplorePeriod, string> = { day: 'today', week: 'this week', month: 'this month' };

/** `today` / `this week` / `this month`, for "+N today" and "#1 this week". */
export function periodLabel(period: ExplorePeriod): string {
  return PERIOD_LABELS[period];
}

function oneDecimal(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** `880`, `3.1k`, `14.2k`, `1k`, `1.2M`: one decimal at most, trailing `.0` dropped. */
export function formatCompactCount(count: number): string {
  const value = Math.max(0, Math.round(count));
  if (value < 1000) return String(value);
  // 999_950 rounds to 1000.0k, so it is promoted to the next unit.
  if (value < 999_950) return `${oneDecimal(value / 1000)}k`;
  if (value < 999_950_000) return `${oneDecimal(value / 1_000_000)}M`;
  return `${oneDecimal(value / 1_000_000_000)}B`;
}

/** `+38%`, `-12%`, `0%`: the week-over-week figure next to a trending tag. */
export function formatGrowth(percent: number): string {
  return percent > 0 ? `+${percent}%` : `${percent}%`;
}

/** The name a byline shows: a person's display name, or an organization's name. */
export function publisherName(publisher: ExplorePublisher): string {
  return publisher.type === 'user' ? publisher.displayName : publisher.name;
}

export function publisherImageUrl(publisher: ExplorePublisher): string | undefined {
  return (publisher.type === 'user' ? publisher.avatarUrl : publisher.logoUrl) ?? undefined;
}

/** Up to two initials, for an avatar with no image. */
export function initialsOf(name: string): string {
  const initials = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(word => word[0].toUpperCase())
    .join('');
  return initials || '?';
}
