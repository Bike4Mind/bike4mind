import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));

const endUrl = (id: string) => `/api/voice/v2/sessions/${id}/end`;
const activityUrl = (id: string) => `/api/voice/v2/sessions/${id}/activity`;
const postsTo = (url: string) => h.post.mock.calls.filter(call => call[0] === url);

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('callHold', () => {
  let hold: typeof import('./callHold');

  beforeEach(async () => {
    vi.resetModules();
    h.post.mockReset();
    h.post.mockResolvedValue({ data: {} });
    hold = await import('./callHold');
  });

  afterEach(() => vi.useRealTimers());

  describe('settleHold', () => {
    it('ends the hold of the notebook and does nothing without one', async () => {
      hold.settleHold(null);
      hold.settleHold('nb-1');
      await flush();

      expect(h.post.mock.calls).toEqual([[endUrl('nb-1'), {}]]);
    });

    it('sends each settle only after the one before it was answered', async () => {
      let answer!: (value: unknown) => void;
      h.post.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));

      hold.settleHold('nb-1');
      hold.settleHold('nb-2');
      await flush();
      expect(postsTo(endUrl('nb-2'))).toHaveLength(0);

      answer({ data: {} });
      await flush();
      expect(postsTo(endUrl('nb-2'))).toHaveLength(1);
    });

    it('waits for a connect report still in flight, so /end claims the hold after it lands', async () => {
      let answerBeat!: (value: unknown) => void;
      h.post.mockImplementationOnce(() => new Promise(resolve => (answerBeat = resolve)));

      const stopBeats = hold.startActivityBeats('nb-1', null);
      stopBeats();
      hold.settleHold('nb-1');
      await flush();
      expect(postsTo(endUrl('nb-1'))).toHaveLength(0);

      answerBeat({ data: {} });
      await flush();
      expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
    });

    it('still settles when the connect report fails', async () => {
      h.post.mockRejectedValueOnce(new Error('offline'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      hold.startActivityBeats('nb-1', null)();
      hold.settleHold('nb-1');
      await hold.holdsSettled();

      expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
    });

    it('keeps the chain going after a settle fails', async () => {
      h.post.mockRejectedValueOnce(new Error('offline'));

      hold.settleHold('nb-1');
      hold.settleHold('nb-2');
      await hold.holdsSettled();

      expect(postsTo(endUrl('nb-2'))).toHaveLength(1);
    });
  });

  describe('settleHoldAsPageCloses', () => {
    const fetchMock = vi.fn();
    const keptAliveTo = () => fetchMock.mock.calls.map(([url, init]) => ({ url, keepalive: init?.keepalive }));
    beforeEach(() => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('ends the hold as the page goes once the connect report was answered', async () => {
      hold.startActivityBeats('nb-1', null)();
      await flush();

      hold.settleHoldAsPageCloses('nb-1');

      expect(keptAliveTo()).toEqual([{ url: endUrl('nb-1'), keepalive: true }]);
    });

    it('sends the connect report again instead of /end while it is still unanswered', async () => {
      h.post.mockImplementationOnce(() => new Promise(() => {}));
      hold.startActivityBeats('nb-1', null)();

      hold.settleHoldAsPageCloses('nb-1');

      // One request, so /end can never claim the hold before the connect lands; the sweep settles it.
      expect(keptAliveTo()).toEqual([{ url: activityUrl('nb-1'), keepalive: true }]);
    });

    it('sends the connect report again when the first one failed', async () => {
      h.post.mockRejectedValueOnce(new Error('offline'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      hold.startActivityBeats('nb-1', null)();
      await flush();

      hold.settleHoldAsPageCloses('nb-1');

      expect(keptAliveTo()).toEqual([{ url: activityUrl('nb-1'), keepalive: true }]);
    });

    it('ends the next call on the notebook when the last one hung up with its report unanswered', async () => {
      h.post.mockRejectedValueOnce(new Error('offline'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      hold.startActivityBeats('nb-1', null)();
      hold.settleHold('nb-1');
      await hold.holdsSettled();

      hold.settleHoldAsPageCloses('nb-1');

      expect(keptAliveTo()).toEqual([{ url: endUrl('nb-1'), keepalive: true }]);
    });

    it('ends a call that never connected', () => {
      hold.settleHoldAsPageCloses('nb-1');

      expect(keptAliveTo()).toEqual([{ url: endUrl('nb-1'), keepalive: true }]);
    });
  });

  describe('holdsSettled', () => {
    it('waits for the settles issued so far', async () => {
      let answer!: (value: unknown) => void;
      h.post.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));
      hold.settleHold('nb-1');

      const waited = vi.fn();
      void hold.holdsSettled().then(waited);
      await flush();
      expect(waited).not.toHaveBeenCalled();

      answer({ data: {} });
      await flush();
      expect(waited).toHaveBeenCalled();
    });
  });

  describe('startActivityBeats', () => {
    it('sends the connect timings with the first beat only, then beats every 30 seconds until stopped', async () => {
      vi.useFakeTimers();
      const stop = hold.startActivityBeats('nb-1', { connected: 1200 });

      await vi.advanceTimersByTimeAsync(hold.VOICE_HEARTBEAT_MS * 2);
      expect(postsTo(activityUrl('nb-1')).map(call => call[1])).toEqual([
        { connectTimings: { connected: 1200 } },
        {},
        {},
      ]);

      stop();
      await vi.advanceTimersByTimeAsync(hold.VOICE_HEARTBEAT_MS * 2);
      expect(postsTo(activityUrl('nb-1'))).toHaveLength(3);
    });

    it('sends an empty first beat when nothing was timed', () => {
      const stop = hold.startActivityBeats('nb-1', null);
      stop();

      expect(postsTo(activityUrl('nb-1')).map(call => call[1])).toEqual([{}]);
    });

    it('swallows a failed beat', async () => {
      h.post.mockRejectedValueOnce(new Error('offline'));
      const stop = hold.startActivityBeats('nb-1', null);
      await flush();
      stop();

      expect(postsTo(activityUrl('nb-1'))).toHaveLength(1);
    });
  });
});
