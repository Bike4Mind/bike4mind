export const ACCEPTED_TIME_FORMS =
  "'now', ISO 8601 with Z (2026-03-01T14:05:00Z), or ISO 8601 with an offset (2026-03-01T22:05:00+08:00 or +0800)";

const ISO_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/;

export class OperatorTimeError extends Error {}

/**
 * Parses an operator-typed time. A time without a zone is refused rather than read in the shell's
 * local zone, so the same command gives the same instant from any machine.
 */
export function parseOperatorTime(input: string, nowMs: number): number {
  const trimmed = input.trim();
  if (trimmed.toLowerCase() === 'now') return nowMs;
  const match = ISO_WITH_ZONE.exec(trimmed);
  if (!match) throw new OperatorTimeError(`Cannot read time "${input}". Use ${ACCEPTED_TIME_FORMS}.`);
  const [, year, month, day, hour, minute, second = '00', zone] = match;
  const offset = zone === 'Z' ? '+00:00' : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  const offsetHours = Number(offset.slice(1, 3));
  const offsetMinutes = Number(offset.slice(4, 6));
  const fields = [Number(month), Number(day), Number(hour), Number(minute), Number(second)];
  const [mo, d, h, mi, s] = fields;
  const validDay = new Date(Date.UTC(Number(year), mo - 1, d)).getUTCDate() === d;
  if (mo < 1 || mo > 12 || !validDay || h > 23 || mi > 59 || s > 59 || offsetHours > 14 || offsetMinutes > 59) {
    throw new OperatorTimeError(`Time "${input}" is out of range. Use ${ACCEPTED_TIME_FORMS}.`);
  }
  const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`);
  if (!Number.isFinite(parsed)) throw new OperatorTimeError(`Cannot read time "${input}". Use ${ACCEPTED_TIME_FORMS}.`);
  return Math.floor(parsed / 1000) * 1000;
}

export function isoUtc(valueMs: number): string {
  return new Date(valueMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** UTC and the operator's local reading of one instant, for the confirmation output. */
export function formatBoth(valueMs: number, timeZone?: string): string {
  const local = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'long',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(valueMs));
  return `${isoUtc(valueMs)} (local: ${local})`;
}
