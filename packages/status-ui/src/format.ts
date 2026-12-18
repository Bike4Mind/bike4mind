const pad = (value: number): string => String(value).padStart(2, '0');

/** "23 Nov 2026, 19:40 UTC" */
export function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const month = new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' }).format(date);
  return `${date.getUTCDate()} ${month} ${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** Local time with the zone abbreviation, for example "23 Nov 2026, 11:40 PST". */
export function formatLocal(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  })
    .format(date)
    .replace(/,? at /, ', ');
}

/** Local time with the UTC time beside it: "23 Nov 2026, 11:40 PST (19:40 UTC)". */
export function formatWithUtc(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const local = formatLocal(iso, timeZone);
  return local.endsWith('UTC') ? local : `${local} (${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC)`;
}

export const utcDay = (iso: string): string => new Date(iso).toISOString().slice(0, 10);

export function formatUtcDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(
    date
  );
}

export function addUtcDays(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** The footer sentence: when the probes last ran and what started the run. */
export function checkedText(probesAsOf: string, trigger: 'scheduled' | 'manual' | null, timeZone?: string): string {
  const when = formatWithUtc(probesAsOf, timeZone);
  if (trigger === 'scheduled') return `Checked ${when} (scheduled)`;
  if (trigger === 'manual') return `Checked ${when}, run manually by an admin`;
  return `Checked ${when}`;
}
