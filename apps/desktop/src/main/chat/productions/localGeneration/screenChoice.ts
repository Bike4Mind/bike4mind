import type { LocalGenerationRequest } from './LocalGenerator';
import { pickSceneTemplate, sceneShot, screenIndex } from './sceneStyle';

/** Words that say an image is a screenshot, or carry no meaning, but not what it shows. */
const GENERIC = new Set(
  (
    'screen screenshot image img picture photo capture preview demo page app brand product file untitled ' +
    'copy shot final new light dark png jpg jpeg webp the and for with your our from that this you all can are its has'
  ).split(' ')
);

/** Uploads made before screenshots kept their own names; the name says nothing about the screen. */
const UNNAMED_UPLOAD = /^project-screen-\d+/i;

const singular = (word: string) => (word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word);

/** The meaningful words of a file name, alt text or shot text, lower case and singular. */
function meaningfulWords(text: string): Set<string> {
  const words = text
    .replace(UNNAMED_UPLOAD, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter(word => !GENERIC.has(word));
  return new Set(
    (words ?? []).map(singular).filter(word => word.length >= 3 && !/^\d/.test(word) && !GENERIC.has(word))
  );
}

interface ShotText {
  title?: string;
  line?: string;
  description?: string;
  prompt?: string;
  intent?: string;
}

const FIELDS = ['title', 'line', 'description', 'prompt', 'intent'] as const;
const WEIGHTS: Record<keyof ShotText, number> = { title: 3, line: 2, description: 1, prompt: 1, intent: 0 };

function shotText(value: unknown): ShotText {
  const entry = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const text: ShotText = {};
  for (const field of FIELDS) {
    const part = entry[field];
    if (typeof part === 'string') text[field] = part;
  }
  return text;
}

/** Each of the screen's words counts once, at the most telling part of the shot that has it. */
function matchScore(shot: ShotText, screenWords: ReadonlySet<string>): number {
  const parts = FIELDS.map(field => ({ weight: WEIGHTS[field], words: meaningfulWords(shot[field] ?? '') }));
  let score = 0;
  for (const word of screenWords) {
    score += Math.max(0, ...parts.map(part => (part.words.has(word) ? part.weight : 0)));
  }
  return score;
}

/**
 * The screen of each shot in `positions`: best name matches first, then by storyboard position. No screen repeats
 * until every one has been shown.
 */
function assignScreens(
  shots: readonly ShotText[],
  positions: readonly number[],
  labels: readonly (string | undefined)[]
): Map<number, number> {
  const screens = labels.map(label => meaningfulWords(label ?? ''));
  const matches = positions
    .flatMap(shot => screens.map((words, screen) => ({ shot, screen, score: matchScore(shots[shot]!, words) })))
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score || a.shot - b.shot || a.screen - b.screen);
  const chosen = new Map<number, number>();
  while (chosen.size < positions.length) {
    const unused = new Set(screens.keys());
    for (const { shot, screen } of matches) {
      if (chosen.has(shot) || !unused.has(screen)) continue;
      chosen.set(shot, screen);
      unused.delete(screen);
    }
    for (const shot of positions) {
      if (unused.size === 0) break;
      if (chosen.has(shot)) continue;
      let screen = screenIndex({ index: shot }, screens.length);
      while (!unused.has(screen)) screen = (screen + 1) % screens.length;
      chosen.set(shot, screen);
      unused.delete(screen);
    }
  }
  return chosen;
}

/**
 * Which of the screens this shot shows. The whole storyboard (`options.storyboard`) is assigned at once, so the key
 * frame and clip steps, which each see one shot, agree on it.
 */
export function chooseScreen(
  request: Pick<LocalGenerationRequest, 'prompt' | 'line' | 'options'>,
  labels: readonly (string | undefined)[]
): number {
  if (labels.length < 2) return 0;
  const index = sceneShot(request).index ?? 0;
  const listed = request.options?.storyboard;
  if (Array.isArray(listed) && index < listed.length) {
    const shots = listed.map(shotText);
    const showing = [...shots.keys()].filter(position => {
      const { line, ...options } = shots[position]!;
      const shot = sceneShot({ line, options: { ...options, shotIndex: position, shotCount: shots.length } });
      return pickSceneTemplate(shot, { screens: true }) === 'product-screen';
    });
    const screen = assignScreens(shots, showing, labels).get(index);
    if (screen !== undefined) return screen;
  }
  const own = shotText({ ...request.options, line: request.line, prompt: request.prompt });
  const scores = labels.map(label => matchScore(own, meaningfulWords(label ?? '')));
  const best = Math.max(...scores);
  return best > 0 ? scores.indexOf(best) : screenIndex({ index }, labels.length);
}
