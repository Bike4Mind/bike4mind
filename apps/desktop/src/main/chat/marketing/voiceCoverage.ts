import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { MeasureAudioMs } from './voice';

/** Longest the video may run on after the narration ends: room for the end card, no more. */
export const MAX_VOICE_TAIL_SECONDS = 1.5;
/** Latest the narration may start; the hook is spoken, not shown over silence. */
export const MAX_VOICE_START_SECONDS = 1;
/** Slack for rounding between the declared timings and the measured clip. */
const TIMING_TOLERANCE_SECONDS = 0.1;
/** The shortest cut renderCut accepts, so a suggested length below it means the script is too short. */
const MIN_CUT_SECONDS = 15;
/** The end card the fix suggests: a beat after the last word, inside MAX_VOICE_TAIL_SECONDS. */
const SUGGESTED_END_CARD_SECONDS = 1;
/** Narration pace the prompts size scripts by. */
const WORDS_PER_SECOND = 2.5;

export type Attributes = ReadonlyMap<string, string>;

export type CompositionAudioTiming = {
  videoSeconds: number;
  /** Undefined when the composition has no `<audio id="voice">`. */
  voice?: { src: string; startSeconds: number; declaredSeconds?: number };
};

const OPENING_TAG = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
const ATTRIBUTE = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function attributesOf(source: string): Attributes {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1]?.toLowerCase();
    if (name !== undefined && !attributes.has(name)) attributes.set(name, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

/** Comments and scripts can spell tags (the starter's own comment shows a voice element), so neither counts. */
function markupOnly(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ');
}

function seconds(attributes: Attributes, name: string, element: string): number | undefined {
  const raw = attributes.get(name);
  if (raw === undefined) return undefined;
  const value = Number(raw.trim());
  if (raw.trim() === '' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Refused: the ${element} has ${name}="${raw}", which is not a number of seconds.`);
  }
  return value;
}

/** The attributes of the composition's root element (the first with data-composition-id), or undefined. */
export function readRootAttributes(html: string): Attributes | undefined {
  for (const match of markupOnly(html).matchAll(OPENING_TAG)) {
    const attributes = attributesOf(match[2] ?? '');
    if (attributes.has('data-composition-id')) return attributes;
  }
  return undefined;
}

/** The root's declared length and the narration element's timing, read from the composition's markup. */
export function readCompositionTiming(html: string): CompositionAudioTiming {
  let root: Attributes | undefined;
  let voice: Attributes | undefined;
  for (const match of markupOnly(html).matchAll(OPENING_TAG)) {
    const attributes = attributesOf(match[2] ?? '');
    if (root === undefined && attributes.has('data-composition-id')) root = attributes;
    if (voice === undefined && match[1]?.toLowerCase() === 'audio' && attributes.get('id') === 'voice') {
      voice = attributes;
    }
  }
  if (root === undefined) throw new Error('Refused: the composition has no root element with data-composition-id.');
  const videoSeconds = seconds(root, 'data-duration', 'root element');
  if (videoSeconds === undefined || videoSeconds === 0) {
    throw new Error('Refused: the root element needs data-duration, the length of the cut in seconds.');
  }
  if (voice === undefined) return { videoSeconds };
  const src = voice.get('src');
  if (!src) throw new Error('Refused: <audio id="voice"> has no src; use the audio path marketing_voice returned.');
  const declaredSeconds = seconds(voice, 'data-duration', '<audio id="voice">');
  return {
    videoSeconds,
    voice: {
      src,
      startSeconds: seconds(voice, 'data-start', '<audio id="voice">') ?? 0,
      ...(declaredSeconds === undefined ? {} : { declaredSeconds }),
    },
  };
}

const format = (value: number) => `${value.toFixed(1)} s`;

/** Where the fix is to re-voice rather than retime: a cut sized to the narration would be under the minimum. */
function lengthAdvice(voiceEnd: number): string {
  const suggested = voiceEnd + SUGGESTED_END_CARD_SECONDS;
  if (suggested >= MIN_CUT_SECONDS) {
    return (
      `Set the root data-duration to about ${format(suggested)} (the narration end plus a short end card), ` +
      'retime the scenes, captions and end card to fit inside it, and check again.'
    );
  }
  const words = Math.ceil((MIN_CUT_SECONDS + 3) * WORDS_PER_SECOND);
  return (
    `A cut sized to this narration would be ${format(suggested)}, under the ${MIN_CUT_SECONDS} s minimum, so the ` +
    `script is too short: write a longer one that voices every beat (about ${WORDS_PER_SECOND} words per second, ` +
    `around ${words} words), call marketing_voice again, then set the root data-duration to the new narration end ` +
    'plus a short end card.'
  );
}

/**
 * Throws, saying how to fix it, unless the narration starts within MAX_VOICE_START_SECONDS, plays whole, and ends
 * at most MAX_VOICE_TAIL_SECONDS before the video does. Only `<audio id="voice">` counts: a music bed never does.
 */
export function assertVoiceCoversVideo(timing: CompositionAudioTiming, measuredVoiceSeconds: number): void {
  const { videoSeconds, voice } = timing;
  if (voice === undefined) {
    throw new Error(
      'Refused: the composition has no narration. Add <audio id="voice" data-start="0" data-duration="<seconds>" ' +
        'src="<audio>"> inside the root element, with the audio path and length marketing_voice returned.'
    );
  }
  if (voice.startSeconds > MAX_VOICE_START_SECONDS + TIMING_TOLERANCE_SECONDS) {
    throw new Error(
      `Refused: the narration starts at ${format(voice.startSeconds)}; it must start within ` +
        `${MAX_VOICE_START_SECONDS} s so the hook is spoken. Set data-start on <audio id="voice"> to 0.`
    );
  }
  if (voice.declaredSeconds !== undefined && voice.declaredSeconds < measuredVoiceSeconds - TIMING_TOLERANCE_SECONDS) {
    throw new Error(
      `Refused: <audio id="voice"> has data-duration="${voice.declaredSeconds}" but the narration is ` +
        `${format(measuredVoiceSeconds)} long, so it would be cut off. Set data-duration to ` +
        `${measuredVoiceSeconds.toFixed(2)}.`
    );
  }
  const voiceEnd = voice.startSeconds + measuredVoiceSeconds;
  if (voiceEnd > videoSeconds + TIMING_TOLERANCE_SECONDS) {
    throw new Error(
      `Refused: the narration ends at ${format(voiceEnd)} but the video is only ${format(videoSeconds)} long, so ` +
        `the last words would be cut. ${lengthAdvice(voiceEnd)}`
    );
  }
  const silence = videoSeconds - voiceEnd;
  if (silence > MAX_VOICE_TAIL_SECONDS + TIMING_TOLERANCE_SECONDS) {
    throw new Error(
      `Refused: the narration ends at ${format(voiceEnd)} but the video runs to ${format(videoSeconds)}, leaving ` +
        `${format(silence)} without narration; at most ${MAX_VOICE_TAIL_SECONDS} s is allowed for the end card. ` +
        lengthAdvice(voiceEnd)
    );
  }
}

/**
 * Reads `<compositionDir>/index.html`, measures the narration file it points at (which must sit inside the
 * composition, where syncRunAssets copied it) and applies assertVoiceCoversVideo.
 */
export async function checkVoiceCoverage(
  compositionDir: string,
  measureDurationMs: MeasureAudioMs,
  signal: AbortSignal
): Promise<void> {
  const timing = readCompositionTiming(await readFile(join(compositionDir, 'index.html'), 'utf8'));
  if (timing.voice === undefined) return assertVoiceCoversVideo(timing, 0);
  const root = await realpath(compositionDir);
  const voicePath = await realpath(join(root, timing.voice.src)).catch(() => null);
  if (voicePath === null || !voicePath.startsWith(root + sep)) {
    throw new Error(
      `Refused: the narration file "${timing.voice.src}" is not in the composition. Use the voice/... path ` +
        'marketing_voice returned.'
    );
  }
  assertVoiceCoversVideo(timing, (await measureDurationMs(voicePath, signal)) / 1000);
}
