import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { beginConnectProbe, endConnectProbe, markConnectStep, markSessionRequest } from './connectProbe';

class FakePeerConnection extends EventTarget {
  iceConnectionState = 'new';
  connectionState = 'new';
  createOffer() {
    return Promise.resolve({ type: 'offer', sdp: '' });
  }
  setRemoteDescription() {
    return Promise.resolve();
  }
}

describe('connectProbe', () => {
  let clock: number;
  let getUserMedia: ReturnType<typeof vi.fn>;
  const nativeCreateOffer = FakePeerConnection.prototype.createOffer;
  const nativeSetRemoteDescription = FakePeerConnection.prototype.setRemoteDescription;

  beforeEach(() => {
    clock = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    getUserMedia = vi.fn().mockResolvedValue({});
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
  });

  afterEach(() => {
    endConnectProbe();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports each marked step in ms since the probe began', () => {
    beginConnectProbe();
    clock = 1250;
    markConnectStep('session');
    clock = 3100;
    markConnectStep('connected');

    expect(endConnectProbe()).toEqual({ session: 250, connected: 2100 });
  });

  it('keeps the first time a step was reached', () => {
    beginConnectProbe();
    clock = 1100;
    markConnectStep('session');
    clock = 1900;
    markConnectStep('session');

    expect(endConnectProbe()).toEqual({ session: 100 });
  });

  it('times the microphone requests the SDK makes, and passes them through', async () => {
    beginConnectProbe();
    clock = 1300;
    const first = navigator.mediaDevices.getUserMedia({ audio: true });
    clock = 1700;
    await first;
    clock = 1800;
    const second = navigator.mediaDevices.getUserMedia({ audio: true });
    clock = 1820;
    await second;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(endConnectProbe()).toEqual({ mic1Start: 300, mic1Done: 700, mic2Start: 800, mic2Done: 820 });
  });

  it('does not swallow a refused microphone request', async () => {
    const refusal = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    getUserMedia.mockRejectedValue(refusal);
    beginConnectProbe();

    await expect(navigator.mediaDevices.getUserMedia({ audio: true })).rejects.toBe(refusal);
    expect(endConnectProbe()).toEqual({ mic1Start: 0 });
  });

  it('times the media connection through its offer, answer and states', async () => {
    beginConnectProbe();
    const pc = new FakePeerConnection() as unknown as RTCPeerConnection & FakePeerConnection;
    clock = 1400;
    await pc.createOffer();
    clock = 1650;
    await pc.setRemoteDescription({ type: 'answer', sdp: '' });
    clock = 1800;
    pc.iceConnectionState = 'connected';
    pc.dispatchEvent(new Event('iceconnectionstatechange'));
    clock = 2100;
    pc.connectionState = 'connected';
    pc.dispatchEvent(new Event('connectionstatechange'));

    expect(endConnectProbe()).toEqual({ offer: 400, signal: 650, ice: 800, media: 1100 });
  });

  describe('page stalls', () => {
    let nextFrame: (() => void) | null;

    beforeEach(() => {
      nextFrame = null;
      vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
        nextFrame = callback;
        return 1;
      });
      vi.stubGlobal('cancelAnimationFrame', () => {
        nextFrame = null;
      });
    });

    const frameAt = (time: number) => {
      clock = time;
      nextFrame?.();
    };

    it('counts the frames that came late, and when the longest stall began', () => {
      beginConnectProbe();
      frameAt(1016);
      frameAt(1032);
      frameAt(1182);
      frameAt(1198);
      frameAt(1698);
      frameAt(1714);

      expect(endConnectProbe()).toEqual({ stalls: 2, stallMs: 650, worstStallMs: 500, worstStallAt: 198 });
    });

    it('reports no stall figures for a connect that never froze', () => {
      beginConnectProbe();
      frameAt(1016);
      frameAt(1032);

      expect(endConnectProbe()).toEqual({});
    });

    it('does not count the time the page was hidden', () => {
      beginConnectProbe();
      frameAt(1016);
      clock = 9000;
      document.dispatchEvent(new Event('visibilitychange'));
      frameAt(9016);

      expect(endConnectProbe()).toEqual({});
    });

    it('stops watching frames when it ends', () => {
      beginConnectProbe();
      endConnectProbe();

      expect(nextFrame).toBeNull();
    });
  });

  describe('the start request', () => {
    const URL = 'https://app.test/api/voice/realtime/sessions';
    let entries: Array<Partial<PerformanceResourceTiming>>;

    beforeEach(() => {
      entries = [];
      vi.spyOn(performance, 'getEntriesByType').mockImplementation(() => entries as unknown as PerformanceEntryList);
    });

    it('records when it left and when its response arrived, by the network clock', () => {
      beginConnectProbe();
      entries = [
        { name: URL, startTime: 400, responseEnd: 1500 },
        { name: URL, startTime: 1020, responseEnd: 1890 },
        { name: 'https://app.test/api/other', startTime: 1030, responseEnd: 1100 },
      ];

      markSessionRequest('/api/voice/realtime/sessions');

      expect(endConnectProbe()).toEqual({ sessionSent: 20, sessionReceived: 890 });
    });

    it('finds it among the timings it watched arrive when the browser list is full', () => {
      let deliver: ((entries: Array<Partial<PerformanceResourceTiming>>) => void) | null = null;
      vi.stubGlobal(
        'PerformanceObserver',
        class {
          constructor(callback: (list: { getEntries: () => unknown[] }) => void) {
            deliver = found => callback({ getEntries: () => found });
          }
          observe() {}
          disconnect() {}
          takeRecords() {
            return [];
          }
        }
      );
      beginConnectProbe();
      deliver!([{ name: URL, startTime: 1010, responseEnd: 1700 }]);

      markSessionRequest('/api/voice/realtime/sessions');

      expect(endConnectProbe()).toEqual({ sessionSent: 10, sessionReceived: 700 });
    });

    it('records nothing when the browser kept no timing for it', () => {
      beginConnectProbe();

      markSessionRequest('/api/voice/realtime/sessions');

      expect(endConnectProbe()).toEqual({});
    });
  });

  it('puts the browser APIs back when it ends', () => {
    beginConnectProbe();
    expect(navigator.mediaDevices.getUserMedia).not.toBe(getUserMedia);

    endConnectProbe();

    expect(navigator.mediaDevices.getUserMedia).toBe(getUserMedia);
    expect(FakePeerConnection.prototype.createOffer).toBe(nativeCreateOffer);
    expect(FakePeerConnection.prototype.setRemoteDescription).toBe(nativeSetRemoteDescription);
  });

  it('ends the previous probe when a new one begins', () => {
    beginConnectProbe();
    clock = 1500;
    markConnectStep('session');
    beginConnectProbe();
    clock = 1600;
    markConnectStep('connected');

    expect(endConnectProbe()).toEqual({ connected: 100 });
    expect(navigator.mediaDevices.getUserMedia).toBe(getUserMedia);
  });

  it('reports nothing when no probe is running', () => {
    markConnectStep('session');

    expect(endConnectProbe()).toBeNull();
  });

  it('works where the browser has no microphone or WebRTC API', () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('RTCPeerConnection', undefined);

    beginConnectProbe();
    clock = 1010;
    markConnectStep('session');

    expect(endConnectProbe()).toEqual({ session: 10 });
  });
});
