// The sounds that frame a voice call: three short pips when it goes live and the caller can speak,
// two falling ones when it is over. Synthesized with Web Audio, so there are no audio files to ship.
interface Pip {
  /** Seconds after the cue starts. */
  at: number;
  hz: number;
  level: number;
  /** Seconds from full level back to silence. */
  decay: number;
}

const READY: readonly Pip[] = [
  { at: 0, hz: 740, level: 0.4, decay: 0.03 },
  { at: 0.075, hz: 740, level: 0.4, decay: 0.03 },
  { at: 0.15, hz: 987.77, level: 0.55, decay: 0.06 },
];
const END: readonly Pip[] = [
  { at: 0, hz: 987.77, level: 0.4, decay: 0.03 },
  { at: 0.075, hz: 740, level: 0.5, decay: 0.06 },
];
const LEAD_IN_S = 0.03;
const ATTACK_S = 0.003;
const TAIL_S = 0.02;
const VOLUME = 0.22;
// Slow outputs (Bluetooth) play behind the audio clock; closing on time would clip the last pip.
const OUTPUT_LATENCY_MARGIN_MS = 150;
// An exponential ramp cannot start from or reach zero.
const SILENT = 0.0001;

let context: AudioContext | null = null;
let primes = 0;

/**
 * Call from the click that starts the call. Browsers only let audio start inside a user gesture,
 * and the first cue plays seconds later, when the call connects.
 */
export function primeCallCues(): void {
  primes += 1;
  if (typeof AudioContext === 'undefined') return;
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') void context.resume().catch(() => undefined);
  } catch {
    context = null;
  }
}

/**
 * Schedules the pips and returns how long they take in seconds, or 0 when nothing can play.
 * Never throws: the callers are the call's connect and teardown paths.
 */
function play(pips: readonly Pip[]): number {
  const ctx = context;
  // A context that is not running would play the cue whenever it resumed, long after the moment.
  if (!ctx || ctx.state !== 'running') return 0;

  try {
    const master = ctx.createGain();
    master.gain.value = VOLUME;
    master.connect(ctx.destination);
    const startAt = ctx.currentTime + LEAD_IN_S;
    let length = 0;
    for (const pip of pips) {
      const at = startAt + pip.at;
      const stopAt = at + ATTACK_S + pip.decay + TAIL_S;
      const oscillator = ctx.createOscillator();
      const envelope = ctx.createGain();
      oscillator.frequency.setValueAtTime(pip.hz, at);
      envelope.gain.setValueAtTime(SILENT, at);
      envelope.gain.exponentialRampToValueAtTime(pip.level, at + ATTACK_S);
      envelope.gain.exponentialRampToValueAtTime(SILENT, at + ATTACK_S + pip.decay);
      oscillator.connect(envelope).connect(master);
      oscillator.start(at);
      oscillator.stop(stopAt);
      length = Math.max(length, stopAt - ctx.currentTime);
    }
    return length;
  } catch {
    return 0;
  }
}

export function playReadyCue(): void {
  play(READY);
}

/** Plays the end cue, then lets go of the audio context once it has sounded. */
export function playEndCue(): void {
  const seconds = play(END);
  if (seconds === 0) {
    releaseCallCues();
    return;
  }
  const endedCall = primes;
  setTimeout(
    () => {
      // A call started while the cue was sounding has primed the same context and still needs it.
      if (primes === endedCall) releaseCallCues();
    },
    seconds * 1000 + OUTPUT_LATENCY_MARGIN_MS
  );
}

/** Closes the audio context, so an idle tab does not hold the audio device. */
export function releaseCallCues(): void {
  const closing = context;
  context = null;
  void closing?.close().catch(() => undefined);
}
