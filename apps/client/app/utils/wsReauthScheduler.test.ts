import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createReauthScheduler,
  REAUTH_CONFIRM_TIMEOUT_MS,
  REAUTH_LEAD_MAX_MS,
  REAUTH_LEAD_MIN_MS,
  REAUTH_OVERDUE_JITTER_MS,
  REAUTH_RETRY_BASE_MS,
  REAUTH_RETRY_MAX_MS,
} from './wsReauthScheduler';

const NOW = Date.UTC(2026, 0, 1);
const TTL_MS = 30 * 60_000;

const token = (expMs: number, sid: string | null = 'session-1', iatMs?: number) => {
  const claims = {
    ...(sid && { sid }),
    exp: Math.floor(expMs / 1000),
    ...(iatMs !== undefined && { iat: Math.floor(iatMs / 1000) }),
  };
  return ['h', btoa(JSON.stringify(claims)).replace(/=+$/, ''), 's'].join('.');
};

describe('createReauthScheduler', () => {
  let send: ReturnType<typeof vi.fn<(accessToken: string) => void>>;
  let scheduler: ReturnType<typeof createReauthScheduler>;
  const held = token(NOW + TTL_MS);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    send = vi.fn<(accessToken: string) => void>();
    scheduler = createReauthScheduler(send);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('a token from the same session', () => {
    it('is not sent while the connection is far from expiry, however many arrive', () => {
      scheduler.opened(held);
      for (let i = 1; i <= 20; i++) scheduler.tokenChanged(token(NOW + TTL_MS + i * 1000));

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);

      expect(send).not.toHaveBeenCalled();
    });

    it('is sent once, as the newest token, inside the lead window before expiry', () => {
      scheduler.opened(held);
      for (let i = 1; i <= 20; i++) scheduler.tokenChanged(token(NOW + TTL_MS + i * 1000));
      const newest = token(NOW + TTL_MS + 20_000);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);

      expect(send.mock.calls).toEqual([[newest]]);
    });

    it('is sent at a different moment by connections that hold the same token', () => {
      const sentAt: number[] = [];
      const draws = [0, 0.5, 1];
      draws.forEach(draw => {
        vi.setSystemTime(NOW);
        vi.spyOn(Math, 'random').mockReturnValue(draw);
        const one = createReauthScheduler(() => {
          sentAt.push(Date.now());
          one.closed();
        });
        one.opened(held);
        one.tokenChanged(token(NOW + TTL_MS + 1000));
        vi.advanceTimersByTime(TTL_MS);
      });

      expect(new Set(sentAt).size).toBe(draws.length);
      expect(Math.max(...sentAt) - Math.min(...sentAt)).toBe(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS);
    });

    it('is sent within a short spread when the connection has already lapsed', () => {
      scheduler.opened(held);
      vi.advanceTimersByTime(TTL_MS + 2_000);

      scheduler.tokenChanged(token(Date.now() + TTL_MS));
      expect(send).not.toHaveBeenCalled();

      vi.advanceTimersByTime(REAUTH_OVERDUE_JITTER_MS);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('is not pushed back by further tokens once a send is planned', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      scheduler.opened(held);
      vi.advanceTimersByTime(TTL_MS + 2_000);
      scheduler.tokenChanged(token(Date.now() + TTL_MS));

      for (let i = 1; i <= 10; i++) {
        vi.advanceTimersByTime(REAUTH_OVERDUE_JITTER_MS / 4 - 1);
        if (send.mock.calls.length) break;
        scheduler.tokenChanged(token(Date.now() + TTL_MS + i * 1000));
      }

      expect(send).toHaveBeenCalledTimes(1);
      expect(Date.now() - (NOW + TTL_MS + 2_000)).toBeLessThanOrEqual(REAUTH_OVERDUE_JITTER_MS);
    });

    it('is not sent again once the server confirmed it', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      scheduler.opened(held);
      const next = token(NOW + 2 * TTL_MS);
      scheduler.tokenChanged(next);
      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);
      expect(send).toHaveBeenCalledTimes(1);

      scheduler.confirmed();
      scheduler.tokenChanged(next);
      vi.advanceTimersByTime(2 * TTL_MS);

      expect(send).toHaveBeenCalledTimes(1);
    });

    it('measures the next reauth from the confirmed token, not the one the socket opened with', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      scheduler.opened(held);
      const second = token(NOW + 2 * TTL_MS);
      scheduler.tokenChanged(second);
      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);
      scheduler.confirmed();
      const third = token(NOW + 3 * TTL_MS);
      scheduler.tokenChanged(third);

      vi.advanceTimersByTime(TTL_MS - 1);
      expect(send).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(send.mock.calls).toEqual([[second], [third]]);
    });
  });

  describe('a clock that disagrees with the server', () => {
    const SKEW_MS = 10 * 60_000;
    const LEFT_MS = 5 * 60_000;

    it('does not make the send late when this clock runs behind', () => {
      const serverNow = NOW + SKEW_MS;
      scheduler.opened(token(serverNow + LEFT_MS));

      scheduler.tokenChanged(token(serverNow + TTL_MS, 'session-1', serverNow));
      vi.advanceTimersByTime(LEFT_MS - REAUTH_LEAD_MAX_MS - 1);
      expect(send).not.toHaveBeenCalled();

      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));
      vi.advanceTimersByTime(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS + 1);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not hold the send back when this clock runs ahead', () => {
      const serverNow = NOW - SKEW_MS;
      scheduler.opened(token(NOW + LEFT_MS));
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));

      scheduler.tokenChanged(token(serverNow + TTL_MS, 'session-1', serverNow));
      vi.advanceTimersByTime(LEFT_MS - REAUTH_LEAD_MIN_MS);

      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  describe('a token that is not a refresh of the same session', () => {
    it('is sent at once when it belongs to another session', () => {
      scheduler.opened(held);
      const other = token(NOW + TTL_MS, 'session-2');

      scheduler.tokenChanged(other);

      expect(send.mock.calls).toEqual([[other]]);
    });

    it('is sent at once when either token carries no session id', () => {
      scheduler.opened(token(NOW + TTL_MS, null));
      const next = token(NOW + 2 * TTL_MS, null);

      scheduler.tokenChanged(next);

      expect(send.mock.calls).toEqual([[next]]);
    });

    it('is sent at once when the tokens are opaque', () => {
      scheduler.opened('tok');

      scheduler.tokenChanged('tok-2');

      expect(send.mock.calls).toEqual([['tok-2']]);
    });
  });

  describe('one request at a time', () => {
    it('holds a newer token until the request in flight is answered', () => {
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');
      scheduler.tokenChanged('tok-3');
      scheduler.tokenChanged('tok-4');
      expect(send.mock.calls).toEqual([['tok-2']]);

      scheduler.confirmed();

      expect(send.mock.calls).toEqual([['tok-2'], ['tok-4']]);
    });

    it('does not send the token the connection already runs on', () => {
      scheduler.opened('tok');
      scheduler.tokenChanged('tok');
      scheduler.tokenChanged('tok-2');
      scheduler.confirmed();
      scheduler.tokenChanged('tok-2');

      expect(send.mock.calls).toEqual([['tok-2']]);
    });
  });

  describe('an unanswered request', () => {
    it('is retried only after the wait for an answer plus a delay', () => {
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');

      vi.advanceTimersByTime(REAUTH_CONFIRM_TIMEOUT_MS + REAUTH_RETRY_BASE_MS / 2 - 1);
      expect(send).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(REAUTH_RETRY_BASE_MS / 2 + 1);
      expect(send.mock.calls).toEqual([['tok-2'], ['tok-2']]);
    });

    it('is not retried sooner because another token arrived', () => {
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');
      vi.advanceTimersByTime(REAUTH_CONFIRM_TIMEOUT_MS);

      scheduler.tokenChanged('tok-3');
      scheduler.tokenChanged('tok-4');
      expect(send).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(REAUTH_RETRY_BASE_MS);
      expect(send.mock.calls).toEqual([['tok-2'], ['tok-4']]);
    });

    it('waits longer after each failure, up to a ceiling', () => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');
      const gaps: number[] = [];
      let last = Date.now();
      send.mockImplementation(() => {
        gaps.push(Date.now() - last);
        last = Date.now();
      });

      vi.advanceTimersByTime(60 * 60_000);

      const waits = gaps.map(gap => gap - REAUTH_CONFIRM_TIMEOUT_MS);
      expect(waits.slice(0, 4)).toEqual([
        REAUTH_RETRY_BASE_MS,
        REAUTH_RETRY_BASE_MS * 2,
        REAUTH_RETRY_BASE_MS * 4,
        REAUTH_RETRY_BASE_MS * 8,
      ]);
      expect(Math.max(...waits)).toBe(REAUTH_RETRY_MAX_MS);
    });

    it('stops being retried once a late answer arrives', () => {
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');
      vi.advanceTimersByTime(REAUTH_CONFIRM_TIMEOUT_MS + 1);

      scheduler.confirmed();
      vi.advanceTimersByTime(60 * 60_000);

      expect(send).toHaveBeenCalledTimes(1);
    });

    it('starts from the short delay again after an answer', () => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');
      vi.advanceTimersByTime(REAUTH_CONFIRM_TIMEOUT_MS + REAUTH_RETRY_BASE_MS);
      vi.advanceTimersByTime(REAUTH_CONFIRM_TIMEOUT_MS + REAUTH_RETRY_BASE_MS * 2);
      expect(send).toHaveBeenCalledTimes(3);
      scheduler.confirmed();

      scheduler.tokenChanged('tok-3');
      expect(send).toHaveBeenCalledTimes(4);
      vi.advanceTimersByTime(REAUTH_CONFIRM_TIMEOUT_MS + REAUTH_RETRY_BASE_MS);

      expect(send.mock.calls.at(-1)).toEqual(['tok-3']);
      expect(send).toHaveBeenCalledTimes(5);
    });
  });

  describe('the connection', () => {
    it('gets nothing while it is not open', () => {
      scheduler.tokenChanged('tok-2');
      vi.advanceTimersByTime(TTL_MS);

      expect(send).not.toHaveBeenCalled();
    });

    it('is sent a token that arrived while it was still connecting', () => {
      scheduler.tokenChanged('tok-2');

      scheduler.opened('tok');

      expect(send.mock.calls).toEqual([['tok-2']]);
    });

    it('is sent it once when the open is reported twice', () => {
      scheduler.tokenChanged('tok-2');

      scheduler.opened('tok');
      scheduler.opened('tok');

      expect(send.mock.calls).toEqual([['tok-2']]);
    });

    it('gets nothing when it opened under the token the tab holds', () => {
      scheduler.tokenChanged('tok-2');

      scheduler.opened('tok-2');

      expect(send).not.toHaveBeenCalled();
    });

    it('gets nothing planned for it once it has closed', () => {
      scheduler.opened(held);
      scheduler.tokenChanged(token(NOW + 2 * TTL_MS));

      scheduler.closed();
      vi.advanceTimersByTime(2 * TTL_MS);

      expect(send).not.toHaveBeenCalled();
    });

    it('is not retried after it has closed', () => {
      scheduler.opened('tok');
      scheduler.tokenChanged('tok-2');

      scheduler.closed();
      vi.advanceTimersByTime(60 * 60_000);

      expect(send).toHaveBeenCalledTimes(1);
    });

    it('gets nothing once the tab has signed out', () => {
      scheduler.opened(held);
      scheduler.tokenChanged(token(NOW + 2 * TTL_MS));

      scheduler.tokenChanged(null);
      vi.advanceTimersByTime(2 * TTL_MS);

      expect(send).not.toHaveBeenCalled();
    });

    it('ignores an answer it was not waiting for', () => {
      scheduler.opened(held);
      scheduler.confirmed();
      scheduler.tokenChanged(token(NOW + 2 * TTL_MS));

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);

      expect(send).not.toHaveBeenCalled();
    });
  });
});
