import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createReauthScheduler,
  REAUTH_CONFIRM_TIMEOUT_MS,
  REAUTH_LEAD_MAX_MS,
  REAUTH_LEAD_MIN_MS,
  REAUTH_MIN_GAIN_MS,
  REAUTH_MIN_GAIN_SHARE,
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
      for (let i = 1; i <= 20; i++) scheduler.tokenChanged(token(NOW + 2 * TTL_MS + i * 1000));
      const newest = token(NOW + 2 * TTL_MS + 20_000);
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
        one.tokenChanged(token(NOW + 2 * TTL_MS));
        vi.advanceTimersByTime(TTL_MS);
      });

      expect(new Set(sentAt).size).toBe(draws.length);
      expect(Math.max(...sentAt) - Math.min(...sentAt)).toBe(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS);
    });

    it('is sent within a short spread when the connection has already lapsed', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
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

  describe('a token that barely outlives the one the connection holds', () => {
    const PENDING = () => new Promise<unknown>(() => {});
    const barely = token(NOW + TTL_MS + 3 * 60_000);

    it('is sent in the lead window when the tab cannot be asked for a better one', () => {
      scheduler.opened(held);
      scheduler.tokenChanged(barely);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);

      expect(send.mock.calls).toEqual([[barely]]);
    });

    it('is held back while the tab has been asked and has not answered', () => {
      const request = vi.fn(PENDING);
      scheduler = createReauthScheduler(send, request);
      scheduler.opened(held);
      scheduler.tokenChanged(barely);

      vi.advanceTimersByTime(TTL_MS - 1);

      expect(request).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    });

    it('is sent before the credential lapses when asking the tab failed', async () => {
      scheduler = createReauthScheduler(send, () => Promise.reject(new Error('timeout')));
      scheduler.opened(held);
      scheduler.tokenChanged(barely);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));

      await vi.advanceTimersByTimeAsync(TTL_MS - REAUTH_LEAD_MIN_MS + REAUTH_OVERDUE_JITTER_MS);

      expect(send.mock.calls).toEqual([[barely]]);
    });

    it('is sent as the credential lapses when the tab has still not answered', () => {
      scheduler = createReauthScheduler(send, PENDING);
      scheduler.opened(held);
      scheduler.tokenChanged(barely);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));

      vi.advanceTimersByTime(TTL_MS + REAUTH_OVERDUE_JITTER_MS);

      expect(send.mock.calls).toEqual([[barely]]);
    });

    it('is sent when the timer for asking only fires after the credential lapsed', () => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      const request = vi.fn(PENDING);
      scheduler = createReauthScheduler(send, request);
      scheduler.opened(held);
      scheduler.tokenChanged(barely);
      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);

      // The tab was asleep or throttled through the window.
      vi.setSystemTime(NOW + TTL_MS + 1000);
      vi.advanceTimersByTime(REAUTH_LEAD_MAX_MS + REAUTH_OVERDUE_JITTER_MS);

      expect(request).not.toHaveBeenCalled();
      expect(send.mock.calls[0]).toEqual([barely]);
    });

    it('is not sent once it has expired itself', () => {
      scheduler = createReauthScheduler(send, PENDING);
      scheduler.opened(held);
      scheduler.tokenChanged(token(NOW + TTL_MS + 10_000));

      vi.advanceTimersByTime(TTL_MS - 1);
      vi.setSystemTime(NOW + TTL_MS + 60_000);
      vi.advanceTimersByTime(TTL_MS);

      expect(send).not.toHaveBeenCalled();
    });

    it('is sent in the lead window once it outlives it by the margin, without asking the tab', () => {
      const request = vi.fn(PENDING);
      scheduler = createReauthScheduler(send, request);
      scheduler.opened(held);
      const next = token(NOW + TTL_MS + REAUTH_MIN_GAIN_MS);
      scheduler.tokenChanged(next);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);

      expect(send.mock.calls).toEqual([[next]]);
      expect(request).not.toHaveBeenCalled();
    });

    describe('when it says when it was issued', () => {
      const issuedNow = (ttlMs = TTL_MS) => token(Date.now() + ttlMs, 'session-1', Date.now());
      const untilHeldLapses = () => NOW + TTL_MS - Date.now();

      it('gives way to a new one when it outlives the held token by less than the share of its life', async () => {
        let fresh = '';
        const request = vi.fn(async () => scheduler.tokenChanged((fresh = issuedNow())));
        scheduler = createReauthScheduler(send, request);
        scheduler.opened(held);
        send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));
        vi.advanceTimersByTime(TTL_MS * REAUTH_MIN_GAIN_SHARE - 1000);
        scheduler.tokenChanged(issuedNow());

        await vi.advanceTimersByTimeAsync(untilHeldLapses());

        expect(request).toHaveBeenCalledTimes(1);
        expect(send.mock.calls).toEqual([[fresh]]);
      });

      it('is sent without asking the tab when it outlives the held token by that share', () => {
        const request = vi.fn(PENDING);
        scheduler = createReauthScheduler(send, request);
        scheduler.opened(held);
        send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));
        vi.advanceTimersByTime(TTL_MS * REAUTH_MIN_GAIN_SHARE);
        const next = issuedNow();
        scheduler.tokenChanged(next);

        vi.advanceTimersByTime(untilHeldLapses() - REAUTH_LEAD_MIN_MS);

        expect(send.mock.calls).toEqual([[next]]);
        expect(request).not.toHaveBeenCalled();
      });

      it('still has to clear the fixed margin when its whole life is short', () => {
        const SHORT_TTL_MS = 8 * 60_000;
        // Over the share of a short life, under the fixed margin.
        const GAIN_MS = REAUTH_MIN_GAIN_MS - 30_000;
        const request = vi.fn(PENDING);
        scheduler = createReauthScheduler(send, request);
        scheduler.opened(held);
        vi.advanceTimersByTime(TTL_MS + GAIN_MS - SHORT_TTL_MS);
        scheduler.tokenChanged(issuedNow(SHORT_TTL_MS));

        vi.advanceTimersByTime(untilHeldLapses() - 1);

        expect(request).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
      });
    });

    // Run at both ends of the lead window. The send is answered as it is made: left unanswered
    // until the window closes, one made early in the window would be retried.
    it.each([0, 1])('is not sent when it arrives after a newer one was confirmed (lead draw %s)', draw => {
      vi.spyOn(Math, 'random').mockReturnValue(draw);
      scheduler = createReauthScheduler(send, PENDING);
      scheduler.opened(held);
      const next = token(NOW + 2 * TTL_MS);
      scheduler.tokenChanged(next);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));
      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS + 50);
      expect(send.mock.calls).toEqual([[next]]);

      scheduler.tokenChanged(token(NOW + 2 * TTL_MS + 1000));
      vi.advanceTimersByTime(TTL_MS);

      expect(send.mock.calls).toEqual([[next]]);
    });

    it('is never sent when it is the older of the two', () => {
      scheduler.opened(held);
      scheduler.tokenChanged(token(NOW + TTL_MS - 60_000));

      vi.advanceTimersByTime(2 * TTL_MS);

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('asking the tab for a new token', () => {
    let request: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
    const renewAfter = (delayMs: number, target: () => ReturnType<typeof createReauthScheduler>) => () => {
      setTimeout(() => target().tokenChanged(token(Date.now() + TTL_MS)), delayMs);
      return new Promise<unknown>(resolve => setTimeout(resolve, delayMs));
    };

    beforeEach(() => {
      request = vi.fn<() => Promise<unknown>>(() => new Promise(() => {}));
      scheduler = createReauthScheduler(send, request);
      send.mockImplementation(() => void setTimeout(() => scheduler.confirmed(), 50));
    });

    it('happens once, inside the lead window, when the connection runs on the token the tab holds', async () => {
      request.mockResolvedValue(undefined);
      scheduler.tokenChanged(held);
      scheduler.opened(held);

      await vi.advanceTimersByTimeAsync(TTL_MS - REAUTH_LEAD_MAX_MS - 1);
      expect(request).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS + 1);
      expect(request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2 * TTL_MS);
      expect(request).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    });

    it('happens when the tab only holds a token that expires with the held one', () => {
      scheduler.opened(held);
      scheduler.tokenChanged(token(NOW + TTL_MS + 10_000));

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);

      expect(request).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    });

    it('gets the connection its new token before the held one lapses', () => {
      const sentAt: number[] = [];
      send.mockImplementation(() => {
        sentAt.push(Date.now());
        setTimeout(() => scheduler.confirmed(), 50);
      });
      request.mockImplementation(renewAfter(300, () => scheduler));
      scheduler.tokenChanged(held);
      scheduler.opened(held);

      vi.advanceTimersByTime(TTL_MS);

      expect(sentAt).toHaveLength(1);
      expect(sentAt[0]).toBeLessThan(NOW + TTL_MS - REAUTH_LEAD_MIN_MS + REAUTH_OVERDUE_JITTER_MS + 300);
    });

    it('happens once more for each token the connection is moved to', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      request.mockImplementation(renewAfter(300, () => scheduler));
      scheduler.tokenChanged(held);
      scheduler.opened(held);

      await vi.advanceTimersByTimeAsync(3 * TTL_MS);

      expect(request).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenCalledTimes(3);
    });

    it('is not repeated when the connection re-opens on the same token', async () => {
      request.mockRejectedValue(new Error('timeout'));
      scheduler.tokenChanged(held);
      scheduler.opened(held);
      await vi.advanceTimersByTimeAsync(TTL_MS - REAUTH_LEAD_MIN_MS);
      expect(request).toHaveBeenCalledTimes(1);

      scheduler.closed();
      scheduler.opened(held);
      await vi.advanceTimersByTimeAsync(REAUTH_LEAD_MIN_MS - 1);

      expect(request).toHaveBeenCalledTimes(1);
    });

    it('happens at a different moment for connections that hold the same token', () => {
      const askedAt: number[] = [];
      const draws = [0, 0.5, 1];
      draws.forEach(draw => {
        vi.setSystemTime(NOW);
        vi.spyOn(Math, 'random').mockReturnValue(draw);
        const one = createReauthScheduler(send, () => {
          askedAt.push(Date.now());
          return new Promise(() => {});
        });
        one.tokenChanged(held);
        one.opened(held);
        vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MIN_MS);
        one.closed();
      });

      expect(new Set(askedAt).size).toBe(draws.length);
      expect(Math.max(...askedAt) - Math.min(...askedAt)).toBe(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS);
    });

    it('is done by one of many tabs, and each connection then sends at its own moment before it lapses', () => {
      let seed = 7;
      vi.spyOn(Math, 'random').mockImplementation(() => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
      });
      const TABS = 20;
      const sentAt: number[] = [];
      let asked = 0;
      const tabs: ReturnType<typeof createReauthScheduler>[] = [];
      for (let i = 0; i < TABS; i++) {
        const tab = createReauthScheduler(
          () => {
            sentAt.push(Date.now());
            setTimeout(() => tab.confirmed(), 50);
          },
          () => {
            asked += 1;
            // One exchange, and its token reaches every tab of the browser.
            const renewed = token(Date.now() + TTL_MS);
            setTimeout(() => tabs.forEach(each => each.tokenChanged(renewed)), 300);
            return new Promise(resolve => setTimeout(resolve, 300));
          }
        );
        tabs.push(tab);
        tab.tokenChanged(held);
        tab.opened(held);
      }

      vi.advanceTimersByTime(TTL_MS);

      expect(asked).toBe(1);
      expect(sentAt).toHaveLength(TABS);
      expect(Math.max(...sentAt)).toBeLessThan(NOW + TTL_MS);
      expect(Math.max(...sentAt) - Math.min(...sentAt)).toBeGreaterThan(60_000);
      expect(new Set(sentAt.map(at => Math.floor(at / 1000))).size).toBeGreaterThan(TABS / 2);
    });

    it('leaves each connection with one send when two tabs ask inside the same round trip', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const sent: string[][] = [[], []];
      const tabs: ReturnType<typeof createReauthScheduler>[] = [];
      let exchanges = 0;
      [0, 1].forEach(i => {
        const tab = createReauthScheduler(
          accessToken => {
            sent[i].push(accessToken);
            setTimeout(() => tab.confirmed(), 50);
          },
          () => {
            exchanges += 1;
            // Each exchange mints its own token, a second apart, and both reach both tabs.
            const renewed = token(Date.now() + TTL_MS + exchanges * 1000);
            const delay = 300 + exchanges;
            setTimeout(() => tabs.forEach(each => each.tokenChanged(renewed)), delay);
            return new Promise(resolve => setTimeout(resolve, delay));
          }
        );
        tabs.push(tab);
        tab.tokenChanged(held);
        tab.opened(held);
      });

      vi.advanceTimersByTime(TTL_MS);

      expect(exchanges).toBe(2);
      expect(sent[0]).toHaveLength(1);
      expect(sent[1]).toEqual(sent[0]);
    });

    it('is timed by the server clock when this clock runs behind', () => {
      const serverNow = NOW + 10 * 60_000;
      const issued = token(serverNow + TTL_MS, 'session-1', serverNow);
      scheduler.tokenChanged(issued);
      scheduler.opened(issued);

      vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);
      expect(request).not.toHaveBeenCalled();

      vi.advanceTimersByTime(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS + 1);
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('is timed by the token expiry when the token was issued a while before the tab got it', () => {
      const LEFT_MS = 20 * 60_000;
      const aged = token(NOW + LEFT_MS, 'session-1', NOW + LEFT_MS - TTL_MS);
      scheduler.tokenChanged(aged);
      scheduler.opened(aged);

      vi.advanceTimersByTime(LEFT_MS - REAUTH_LEAD_MAX_MS - 1);
      expect(request).not.toHaveBeenCalled();

      vi.advanceTimersByTime(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS + 1);
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('does not happen once the held token has already lapsed', () => {
      vi.setSystemTime(NOW + TTL_MS + 1000);
      scheduler.tokenChanged(held);
      scheduler.opened(held);

      vi.advanceTimersByTime(TTL_MS);

      expect(request).not.toHaveBeenCalled();
    });

    it('does not happen for a token whose expiry cannot be read', () => {
      scheduler.tokenChanged('tok');
      scheduler.opened('tok');

      vi.advanceTimersByTime(2 * TTL_MS);

      expect(request).not.toHaveBeenCalled();
    });

    it('does not happen after the connection closed', () => {
      scheduler.tokenChanged(held);
      scheduler.opened(held);

      scheduler.closed();
      vi.advanceTimersByTime(2 * TTL_MS);

      expect(request).not.toHaveBeenCalled();
    });

    it('does not happen once the tab has signed out', () => {
      scheduler.tokenChanged(held);
      scheduler.opened(held);

      scheduler.tokenChanged(null);
      vi.advanceTimersByTime(2 * TTL_MS);

      expect(request).not.toHaveBeenCalled();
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
