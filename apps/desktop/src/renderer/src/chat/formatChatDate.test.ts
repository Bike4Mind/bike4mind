import { describe, expect, it } from 'vitest';
import { formatChatDate } from './formatChatDate';

const NOW = new Date(2026, 11, 17, 15, 30);
const at = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month, day, hour, minute).toISOString();
const format = (iso: string) => formatChatDate(iso, NOW, 'en-US');

describe('formatChatDate', () => {
  it('shows the time for a chat from today, including just after midnight', () => {
    expect(format(at(2026, 11, 17, 9, 5))).toBe('9:05 AM');
    expect(format(at(2026, 11, 17, 0, 1))).toBe('12:01 AM');
  });

  it('treats a date ahead of now as today rather than as a weekday', () => {
    expect(format(at(2026, 11, 17, 23, 0))).toBe('11:00 PM');
  });

  it('shows the weekday from yesterday through six days ago', () => {
    expect(format(at(2026, 11, 16, 23, 59))).toBe('Wed');
    expect(format(at(2026, 11, 11, 0, 0))).toBe('Fri');
  });

  it('shows month and day from seven days ago through the start of this year', () => {
    expect(format(at(2026, 11, 10, 12, 0))).toBe('Dec 10');
    expect(format(at(2026, 0, 1, 0, 0))).toBe('Jan 1');
  });

  it('adds the year before this one', () => {
    expect(format(at(2025, 10, 28, 12, 0))).toBe('Nov 28, 2025');
    expect(format(at(2025, 11, 31, 23, 59))).toBe('Dec 31, 2025');
  });

  it('is empty for a date it cannot read', () => {
    expect(format('not a date')).toBe('');
    expect(format('')).toBe('');
  });
});
