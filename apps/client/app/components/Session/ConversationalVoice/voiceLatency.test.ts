import { describe, expect, it } from 'vitest';
import { createVoiceLatencyTracker } from './voiceLatency';

function setup() {
  const clock = { t: 0 };
  const tracker = createVoiceLatencyTracker(() => clock.t);
  const turn = (speechEndsAt: number, agentStartsAt: number) => {
    clock.t = speechEndsAt;
    tracker.vadScore(0.9, false);
    clock.t = agentStartsAt;
    tracker.modeChanged('speaking');
    tracker.modeChanged('listening');
  };
  return { clock, tracker, turn };
}

describe('createVoiceLatencyTracker', () => {
  it('measures from the last speech frame to the agent starting to speak', () => {
    const { clock, tracker } = setup();
    clock.t = 1000;
    tracker.vadScore(0.9, false);
    clock.t = 1400;
    tracker.vadScore(0.8, false);
    clock.t = 1500;
    tracker.vadScore(0.1, false);
    clock.t = 2250;
    tracker.modeChanged('speaking');
    expect(tracker.summary()).toMatchObject({ turns: 1, p50Ms: 850, p95Ms: 850 });
  });

  it('reports p50 and p95 across turns', () => {
    const { tracker, turn } = setup();
    [400, 600, 800, 1000, 3000].forEach((gap, i) => turn(i * 10_000, i * 10_000 + gap));
    expect(tracker.summary()).toMatchObject({ turns: 5, p50Ms: 800, p95Ms: 3000 });
  });

  it('ignores speech while muted, while the agent talks, and an agent turn with no speech before it', () => {
    const { clock, tracker } = setup();
    tracker.vadScore(0.9, true);
    clock.t = 500;
    tracker.modeChanged('speaking');
    tracker.vadScore(0.9, false);
    tracker.modeChanged('listening');
    clock.t = 900;
    tracker.modeChanged('speaking');
    expect(tracker.summary().turns).toBe(0);
  });

  it('drops a gap too long to be an answer', () => {
    const { tracker, turn } = setup();
    turn(0, 20_000);
    expect(tracker.summary().turns).toBe(0);
  });

  it('records the time to connect once and the conversation id', () => {
    const { clock, tracker } = setup();
    clock.t = 100;
    tracker.startConnect();
    clock.t = 1900;
    tracker.connected('conv_1');
    clock.t = 9000;
    tracker.connected();
    expect(tracker.summary()).toMatchObject({ connectMs: 1800, conversationId: 'conv_1' });
  });

  it('keeps the wall-clock marks of recent turns, to line up with the proxy log', () => {
    const { tracker, turn } = setup();
    turn(1000, 3200);
    expect(tracker.summary().recentTurns).toEqual([{ speechEndAt: 1000, audioAt: 3200 }]);
  });
});
