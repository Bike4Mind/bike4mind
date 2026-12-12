import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeParam {
  value = 0;
  setValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
}

class FakeNode {
  connect = vi.fn((next: unknown) => next);
}

class FakeOscillator extends FakeNode {
  frequency = new FakeParam();
  start = vi.fn();
  stop = vi.fn();
}

class FakeGain extends FakeNode {
  gain = new FakeParam();
}

let initialState: AudioContextState;
let contexts: FakeAudioContext[];

class FakeAudioContext {
  state: AudioContextState = initialState;
  currentTime = 10;
  destination = {};
  oscillators: FakeOscillator[] = [];
  resume = vi.fn(async () => {
    this.state = 'running';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  createGain = vi.fn(() => new FakeGain());
  createOscillator = vi.fn(() => {
    const oscillator = new FakeOscillator();
    this.oscillators.push(oscillator);
    return oscillator;
  });

  constructor() {
    contexts.push(this);
  }
}

// The module keeps its audio context at module level, so each test loads a fresh copy.
let cue: typeof import('./callCues');
beforeEach(async () => {
  initialState = 'running';
  contexts = [];
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.resetModules();
  cue = await import('./callCues');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pips = (context: FakeAudioContext) =>
  context.oscillators.map(oscillator => ({
    hz: oscillator.frequency.setValueAtTime.mock.calls[0][0] as number,
    at: oscillator.start.mock.calls[0][0] as number,
  }));

describe('call cues', () => {
  it('plays three short pips, the last one higher, after the starting click primed it', () => {
    cue.primeCallCues();
    cue.playReadyCue();

    const played = pips(contexts[0]);
    expect(played.map(pip => pip.hz)).toEqual([740, 740, 987.77]);
    expect(played[1].at - played[0].at).toBeCloseTo(0.075);
    expect(played[2].at - played[0].at).toBeCloseTo(0.15);
    expect(played[0].at).toBeGreaterThanOrEqual(10);
    for (const oscillator of contexts[0].oscillators) {
      const stopAt = oscillator.stop.mock.calls[0][0] as number;
      expect(stopAt - (oscillator.start.mock.calls[0][0] as number)).toBeLessThan(0.1);
    }
  });

  it('stays silent when no click primed it', () => {
    cue.playReadyCue();

    expect(contexts).toHaveLength(0);
  });

  it('asks a suspended context to resume inside the click', () => {
    initialState = 'suspended';

    cue.primeCallCues();

    expect(contexts[0].resume).toHaveBeenCalledTimes(1);
  });

  it('stays silent rather than late when the browser kept the context suspended', () => {
    initialState = 'suspended';
    cue.primeCallCues();
    contexts[0].state = 'suspended';

    cue.playReadyCue();

    expect(contexts[0].oscillators).toHaveLength(0);
  });

  it('reuses one context across the connects of a call', () => {
    cue.primeCallCues();
    cue.playReadyCue();
    cue.playReadyCue();

    expect(contexts).toHaveLength(1);
    expect(contexts[0].oscillators).toHaveLength(6);
  });

  it('closes the context when released and opens a new one for the next call', () => {
    cue.primeCallCues();
    cue.releaseCallCues();
    cue.playReadyCue();

    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(contexts[0].oscillators).toHaveLength(0);

    cue.primeCallCues();
    cue.playReadyCue();

    expect(contexts).toHaveLength(2);
    expect(contexts[1].oscillators).toHaveLength(3);
  });

  it('does nothing where Web Audio is missing or refuses to start', () => {
    vi.stubGlobal('AudioContext', undefined);
    expect(() => {
      cue.primeCallCues();
      cue.playReadyCue();
      cue.releaseCallCues();
    }).not.toThrow();

    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('not allowed');
        }
      }
    );
    expect(() => {
      cue.primeCallCues();
      cue.playReadyCue();
      cue.playEndCue();
    }).not.toThrow();
  });

  it('swallows a failure inside the audio graph instead of passing it to the call', () => {
    cue.primeCallCues();
    contexts[0].createOscillator.mockImplementation(() => {
      throw new Error('graph torn down');
    });

    expect(() => {
      cue.playReadyCue();
      cue.playEndCue();
    }).not.toThrow();
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it('ends a call with two falling pips, then closes the context once they have sounded', () => {
    vi.useFakeTimers();
    cue.primeCallCues();

    cue.playEndCue();

    expect(pips(contexts[0]).map(pip => pip.hz)).toEqual([987.77, 740]);
    expect(contexts[0].close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it('keeps the context for a call started while the end cue is still sounding', () => {
    vi.useFakeTimers();
    cue.primeCallCues();
    cue.playEndCue();

    cue.primeCallCues();
    vi.advanceTimersByTime(1000);
    cue.playReadyCue();

    expect(contexts).toHaveLength(1);
    expect(contexts[0].close).not.toHaveBeenCalled();
    expect(contexts[0].oscillators).toHaveLength(5);
  });

  it('closes the context at once when the end cue cannot play', () => {
    initialState = 'suspended';
    cue.primeCallCues();
    contexts[0].state = 'suspended';

    cue.playEndCue();

    expect(contexts[0].oscillators).toHaveLength(0);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });
});
