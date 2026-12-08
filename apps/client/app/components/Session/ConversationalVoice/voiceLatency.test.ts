import { describe, expect, it } from 'vitest';
import { createVoiceLatencyTracker } from './voiceLatency';

function setup() {
  const clock = { t: 0 };
  const tracker = createVoiceLatencyTracker(() => clock.t);
  // The caller speaks, ElevenLabs sends the transcript, then the reply's audio arrives.
  const answer = (speechEndsAt: number, agentStartsAt: number, words = 'What time is it?') => {
    clock.t = speechEndsAt;
    tracker.vadScore(0.9, false);
    tracker.userSpoke(words);
    clock.t = agentStartsAt;
    tracker.modeChanged('speaking');
    tracker.modeChanged('listening');
  };
  // Mic level frames at the 50 ms poll rate, from `from` to `to` inclusive.
  const talk = (from: number, to: number, level = 0.2) => {
    for (let t = from; t <= to; t += 50) {
      clock.t = t;
      tracker.micLevel(level, false);
    }
  };
  return { clock, tracker, answer, talk };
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
    tracker.userSpoke('What time is it?');
    clock.t = 2250;
    tracker.modeChanged('speaking');
    expect(tracker.summary()).toMatchObject({ turns: 1, p50Ms: 850, p95Ms: 850 });
  });

  it("takes speech from the mic level until the agent's VAD events arrive, then only from them", () => {
    const { clock, tracker, talk } = setup();
    talk(200, 400);
    expect(tracker.summary().speechSource).toBe('mic-level');
    clock.t = 1000;
    tracker.vadScore(0.9, false);
    clock.t = 1500;
    tracker.vadScore(0.1, false);
    talk(1600, 1800);
    tracker.userSpoke('What time is it?');
    clock.t = 2000;
    tracker.modeChanged('speaking');
    expect(tracker.summary()).toMatchObject({ speechSource: 'agent-vad', p50Ms: 1000 });
  });

  it('counts a mic level as speech only once it holds for 150 ms, so a click is not the end of speech', () => {
    const { clock, tracker, talk } = setup();
    talk(100, 400);
    talk(900, 900);
    talk(1000, 1000, 0.01);
    tracker.userSpoke('What time is it?');
    clock.t = 1400;
    tracker.modeChanged('speaking');
    expect(tracker.summary().p50Ms).toBe(1000);
  });

  it('bridges a short dip between syllables', () => {
    const { clock, tracker, talk } = setup();
    talk(100, 300);
    talk(450, 500);
    tracker.userSpoke('What time is it?');
    clock.t = 1500;
    tracker.modeChanged('speaking');
    expect(tracker.summary().p50Ms).toBe(1000);
  });

  it('reports p50 and p95 across turns', () => {
    const { tracker, answer } = setup();
    [400, 600, 800, 1000, 3000].forEach((gap, i) => answer(i * 10_000, i * 10_000 + gap));
    expect(tracker.summary()).toMatchObject({ turns: 5, p50Ms: 800, p95Ms: 3000 });
  });

  it('ignores speech while muted, while the agent talks, and a reply with no speech before it', () => {
    const { clock, tracker } = setup();
    tracker.vadScore(0.9, true);
    tracker.userSpoke('What time is it?');
    clock.t = 500;
    tracker.modeChanged('speaking');
    tracker.vadScore(0.9, false);
    tracker.modeChanged('listening');
    tracker.userSpoke('And now?');
    clock.t = 900;
    tracker.modeChanged('speaking');
    expect(tracker.summary().turns).toBe(0);
  });

  it('records no turn for agent audio that answers no new transcript, like a gap mid-reply', () => {
    const { clock, tracker, answer } = setup();
    answer(1000, 2000);
    tracker.modeChanged('speaking');
    clock.t = 2500;
    tracker.modeChanged('listening');
    clock.t = 2550;
    tracker.vadScore(0.9, false);
    clock.t = 2600;
    tracker.modeChanged('speaking');
    expect(tracker.summary().turns).toBe(1);
  });

  it('drops a gap too long to be an answer', () => {
    const { tracker, answer } = setup();
    answer(0, 20_000);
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

  it('splits the first connect into its stages and keeps them through a reconnect', () => {
    const { clock, tracker } = setup();
    clock.t = 100;
    tracker.startConnect();
    clock.t = 350;
    tracker.connectStage('micReady');
    clock.t = 1300;
    tracker.connectStage('sessionCreated');
    clock.t = 2900;
    tracker.connected('conv_1');
    clock.t = 9000;
    tracker.connectStage('sessionCreated');
    tracker.connected('conv_2');
    expect(tracker.summary()).toMatchObject({
      connectMs: 2800,
      connectStages: { micReadyMs: 250, sessionCreatedMs: 1200 },
    });
  });

  it('leaves out a connect stage or connect time past ten minutes, as the activity log would reject it', () => {
    const { clock, tracker } = setup();
    tracker.startConnect();
    clock.t = 700_000;
    tracker.connectStage('micReady');
    tracker.connected('conv_1');
    expect(tracker.summary()).toMatchObject({ connectMs: null, connectStages: {} });
  });

  it('keeps the wall-clock marks of recent turns, to line up with the proxy log', () => {
    const { tracker, answer } = setup();
    answer(1000, 3200);
    expect(tracker.summary().recentTurns).toEqual([
      { speechEndAt: 1000, audioAt: 3200, userTurn: 1, conversationId: null },
    ]);
  });

  it('numbers each turn by the spoken user transcripts so far, as the proxy counts its history', () => {
    const { tracker, answer } = setup();
    answer(1000, 2000);
    tracker.userSpoke('...');
    answer(5000, 6000, 'And in Tokyo?');
    expect(tracker.summary().recentTurns.map(t => t.userTurn)).toEqual([1, 2]);
  });

  it('measures to the audio starting to play as well as to its first chunk arriving', () => {
    const { clock, tracker } = setup();
    clock.t = 1000;
    tracker.vadScore(0.9, false);
    tracker.userSpoke('What time is it?');
    clock.t = 2000;
    tracker.modeChanged('speaking');
    clock.t = 2120;
    tracker.playback(true);
    expect(tracker.summary()).toMatchObject({ p50Ms: 1000, playedP50Ms: 1120, playedP95Ms: 1120 });
    expect(tracker.summary().recentTurns[0]).toMatchObject({ audioAt: 2000, playedAt: 2120 });
  });

  it('keeps the first playback start when the audio runs dry mid-reply and resumes', () => {
    const { clock, tracker } = setup();
    tracker.vadScore(0.9, false);
    tracker.userSpoke('What time is it?');
    clock.t = 1000;
    tracker.modeChanged('speaking');
    clock.t = 1100;
    tracker.playback(true);
    clock.t = 1900;
    tracker.playback(false);
    clock.t = 2400;
    tracker.playback(true);
    expect(tracker.summary().recentTurns[0].playedAt).toBe(1100);
    expect(tracker.summary().playedP50Ms).toBe(1100);
  });

  it('leaves out a playback start too late to be the answer', () => {
    const { clock, tracker } = setup();
    tracker.vadScore(0.9, false);
    tracker.userSpoke('What time is it?');
    clock.t = 1000;
    tracker.modeChanged('speaking');
    clock.t = 20_000;
    tracker.playback(true);
    expect(tracker.summary().playedP50Ms).toBeNull();
    expect(tracker.summary().recentTurns[0].playedAt).toBeUndefined();
  });

  it('leaves playedAt unset for a reply that opens while earlier audio still plays', () => {
    const { clock, tracker } = setup();
    tracker.playback(true);
    tracker.vadScore(0.9, false);
    tracker.userSpoke('What time is it?');
    clock.t = 1000;
    tracker.modeChanged('speaking');
    clock.t = 1500;
    tracker.playback(false);
    clock.t = 1600;
    tracker.playback(true);
    expect(tracker.summary().turns).toBe(1);
    expect(tracker.summary().recentTurns[0].playedAt).toBeUndefined();
  });

  it('times an interruption from the barge-in and from its event to the output going silent', () => {
    const { clock, tracker, talk } = setup();
    clock.t = 100;
    tracker.connected('conv_1');
    tracker.modeChanged('speaking');
    tracker.playback(true);
    talk(400, 600);
    clock.t = 650;
    tracker.interrupted();
    clock.t = 690;
    tracker.playback(false);
    expect(tracker.summary()).toMatchObject({
      interruptions: 1,
      stopP50Ms: 40,
      bargeInStopP50Ms: 290,
      bargeInStopP95Ms: 290,
      recentInterruptions: [{ bargeInAt: 400, interruptedAt: 650, silentAt: 690, conversationId: 'conv_1' }],
    });
  });

  it('marks no barge-in when the caller was not heard speaking at the interruption', () => {
    const { clock, tracker, talk } = setup();
    tracker.modeChanged('speaking');
    tracker.playback(true);
    talk(100, 300);
    clock.t = 2000;
    tracker.interrupted();
    clock.t = 2040;
    tracker.playback(false);
    expect(tracker.summary()).toMatchObject({ interruptions: 1, stopP50Ms: 40, bargeInStopP50Ms: null });
    expect(tracker.summary().recentInterruptions[0].bargeInAt).toBeNull();
  });

  it('marks no barge-in from a single loud frame, or from a run too long to be the barge-in itself', () => {
    const { clock, tracker, talk } = setup();
    tracker.modeChanged('speaking');
    tracker.playback(true);
    talk(1000, 1000);
    clock.t = 1100;
    tracker.interrupted();
    clock.t = 1140;
    tracker.playback(false);
    tracker.playback(true);
    talk(2000, 5000);
    clock.t = 5050;
    tracker.interrupted();
    clock.t = 5090;
    tracker.playback(false);
    expect(tracker.summary().recentInterruptions.map(i => i.bargeInAt)).toEqual([null, null]);
  });

  it('records no stop time for an interruption while nothing plays, or for audio that ends on its own', () => {
    const { clock, tracker } = setup();
    tracker.interrupted();
    clock.t = 100;
    tracker.playback(true);
    clock.t = 900;
    tracker.playback(false);
    expect(tracker.summary()).toMatchObject({ interruptions: 0, stopP50Ms: null, recentInterruptions: [] });
  });

  it('drops a pending interruption once the next reply starts before the output went silent', () => {
    const { clock, tracker } = setup();
    tracker.modeChanged('speaking');
    tracker.playback(true);
    clock.t = 500;
    tracker.interrupted();
    tracker.modeChanged('listening');
    clock.t = 1000;
    tracker.vadScore(0.9, false);
    tracker.userSpoke('Stop, tell me the weather');
    clock.t = 1800;
    tracker.modeChanged('speaking');
    clock.t = 6000;
    tracker.playback(false);
    expect(tracker.summary().interruptions).toBe(0);
  });

  it('restarts the turn count with each new conversation, as a reconnect starts a fresh history', () => {
    const { tracker, answer } = setup();
    tracker.connected('conv_1');
    answer(1000, 2000);
    tracker.connected('conv_1');
    answer(5000, 6000, 'And in Tokyo?');
    tracker.connected('conv_2');
    answer(9000, 10_000, 'Are you still there?');
    expect(tracker.summary().recentTurns.map(t => [t.conversationId, t.userTurn])).toEqual([
      ['conv_1', 1],
      ['conv_1', 2],
      ['conv_2', 1],
    ]);
  });

  it('starts a new conversation from a clean state when the old one dropped mid-reply', () => {
    const { clock, tracker } = setup();
    tracker.connected('conv_1');
    tracker.vadScore(0.9, false);
    tracker.userSpoke('What time is it?');
    clock.t = 1000;
    tracker.modeChanged('speaking');
    clock.t = 30_000;
    tracker.connected('conv_2');
    tracker.vadScore(0.9, false);
    tracker.userSpoke('Hello again');
    clock.t = 31_000;
    tracker.modeChanged('speaking');
    clock.t = 31_100;
    tracker.playback(true);
    expect(tracker.summary().recentTurns.map(t => [t.conversationId, t.playedAt])).toEqual([
      ['conv_1', undefined],
      ['conv_2', 31_100],
    ]);
  });
});
