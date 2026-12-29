import { beforeEach, describe, expect, it } from 'vitest';
import { streamsThinkingCount, ThinkingMeter, type ThinkingPace } from './thinkingMeter';

const fromStream: ThinkingPace = { tokensPerSecond: 30, from: 'stream', overheadMs: 1_000 };
const fromRequest: ThinkingPace = {
  tokensPerSecond: 40,
  from: 'request',
  overheadMs: 5_000,
  promptTokensPerSecond: 10_000,
};

describe('ThinkingMeter', () => {
  let clock = 0;
  let stop: AbortController;
  let meter: ThinkingMeter;

  beforeEach(() => {
    clock = 0;
    stop = new AbortController();
    meter = new ThinkingMeter({ signal: stop.signal, promptTokens: 20_000, now: () => clock });
  });

  const stopAt = (ms: number) => {
    clock = ms;
    stop.abort();
  };

  it('is 0 before any call', () => {
    stopAt(60_000);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('sums the provider counts and ignores malformed ones', () => {
    meter.callStarted({});
    [50, null, 70, undefined, NaN, -5, '9'].forEach(tokens => meter.thinkingCounted(tokens));
    expect(meter.unreportedTokens()).toBe(120);
  });

  it('is 0 once the call reported its usage', () => {
    meter.callStarted({ pace: fromStream });
    meter.streamOpened();
    meter.thinkingCounted(500);
    meter.callFinished();
    stopAt(60_000);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('covers only the unfinished call of a tool loop', () => {
    meter.callStarted({});
    meter.thinkingCounted(500);
    meter.callFinished();
    meter.callStarted({});
    meter.thinkingCounted(30);
    expect(meter.unreportedTokens()).toBe(30);
  });

  it('starts again on a retry', () => {
    meter.callStarted({});
    meter.thinkingCounted(500);
    meter.callStarted({});
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('prefers the provider count to the clock', () => {
    meter.callStarted({ pace: fromStream });
    meter.streamOpened();
    meter.thinkingCounted(10);
    stopAt(60_000);
    expect(meter.unreportedTokens()).toBe(10);
  });

  it('times a silent call from its first stream event to the stop, less the overhead', () => {
    meter.callStarted({ pace: fromStream });
    clock = 4_000;
    meter.streamOpened();
    clock = 6_000;
    meter.streamOpened();
    stopAt(15_000);
    clock = 90_000;
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('times from the request, less the prompt reading time', () => {
    meter.callStarted({ pace: fromRequest });
    stopAt(17_000);
    expect(meter.unreportedTokens()).toBe(400);
  });

  it('stops the clock when the answer starts', () => {
    meter.callStarted({ pace: fromStream });
    meter.streamOpened();
    clock = 11_000;
    meter.answerStarted();
    clock = 20_000;
    meter.answerStarted();
    stopAt(40_000);
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('estimates no time for a stream that never opened, a short call, or a call nobody stopped', () => {
    meter.callStarted({ pace: fromStream });
    clock = 30_000;
    expect(meter.unreportedTokens()).toBe(0);
    meter.streamOpened();
    clock = 60_000;
    expect(meter.unreportedTokens()).toBe(0);
    stopAt(30_500);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('covers at most two minutes and never more than the output limit', () => {
    meter.callStarted({ pace: fromStream });
    meter.streamOpened();
    stopAt(3_600_000);
    expect(meter.unreportedTokens()).toBe(119 * 30);

    meter.callStarted({ maxOutputTokens: 1_000 });
    meter.thinkingCounted(4_000);
    expect(meter.unreportedTokens()).toBe(1_000);
  });

  it('takes off thinking text the caller already counts, but not text it left out', () => {
    meter.callStarted({});
    meter.thinkingCounted(1_000);
    meter.thinkingText(500);
    expect(meter.unreportedTokens()).toBe(800);
    expect(meter.unreportedTokens(500)).toBe(1_000);
    meter.thinkingText(100_000);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('needs thinking text where the pace says so', () => {
    meter.callStarted({ pace: { ...fromStream, needsThinkingText: true } });
    meter.streamOpened();
    stopAt(11_000);
    expect(meter.unreportedTokens()).toBe(0);
    meter.thinkingText(25);
    expect(meter.unreportedTokens()).toBe(290);
  });
});

describe('streamsThinkingCount', () => {
  it.each([
    ['claude-opus-4-7', true],
    ['global.anthropic.claude-opus-4-8', true],
    ['claude-opus-5', true],
    ['claude-opus-5-5', true],
    ['claude-sonnet-5-5', true],
    ['global.anthropic.claude-haiku-5-5', true],
    ['claude-opus-4-6', false],
    ['claude-sonnet-4-6', false],
    ['us.anthropic.claude-haiku-4-5-20251001-v1:0', false],
    ['global.anthropic.claude-opus-4-5-20251101-v1:0', false],
    ['claude-fable-5-1', true],
    ['claude-opus-5-6', true],
    ['us.anthropic.claude-sonnet-4-20250514-v1:0', false],
    ['claude-opus-55', false],
  ])('%s: %s', (model, expected) => expect(streamsThinkingCount(model)).toBe(expected));
});
