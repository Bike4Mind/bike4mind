import { Logger } from '@bike4mind/observability';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/auth/TorExitListModel', () => ({ torExitListRepository: { lookup } }));
import { isTorExit } from './torExit';

const HOUR_MS = 60 * 60 * 1000;
const answer = (listed: boolean, ageMs = 0) =>
  lookup.mockResolvedValue({ listed, refreshedAt: new Date(Date.now() - ageMs) });

describe('isTorExit', () => {
  beforeEach(() => {
    lookup.mockReset();
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
  });

  it('answers yes or no from a fresh list', async () => {
    answer(true, 23 * HOUR_MS);
    expect(await isTorExit('192.0.2.1')).toBe(true);
    answer(false, 23 * HOUR_MS);
    expect(await isTorExit('192.0.2.1')).toBe(false);
  });

  it('looks up an IPv4-mapped address as IPv4', async () => {
    answer(false);
    expect(await isTorExit('::FFFF:192.0.2.1')).toBe(false);
    expect(lookup).toHaveBeenCalledWith('192.0.2.1');
  });

  it('answers for IPv6 only when the list has the address', async () => {
    answer(false);
    expect(await isTorExit('2001:db8::1')).toBeNull();
    answer(true);
    expect(await isTorExit('2001:DB8::1')).toBe(true);
    expect(lookup).toHaveBeenLastCalledWith('2001:db8::1');
  });

  it.each([null, undefined, '', 'unknown'])('does not know without an IP (%j)', async ip => {
    expect(await isTorExit(ip)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not know from a missing, stale or unreadable list', async () => {
    lookup.mockResolvedValue(null);
    expect(await isTorExit('192.0.2.1')).toBeNull();
    answer(true, 25 * HOUR_MS);
    expect(await isTorExit('192.0.2.1')).toBeNull();
    lookup.mockRejectedValue(new Error('timeout'));
    expect(await isTorExit('192.0.2.1')).toBeNull();
  });
});
