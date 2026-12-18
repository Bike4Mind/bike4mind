import type { AudioAsset, MusicAsset, SfxAsset } from './manifest';
import { SFX_KINDS } from './manifest';

export type PromptTags = {
  moods: string[];
  tempoBpm?: number;
  tempoBand?: 'slow' | 'medium' | 'fast';
  sfxKind?: (typeof SFX_KINDS)[number];
  /** Plain words from the prompt that are not `key:value` tokens. */
  words?: string[];
};

type SfxKind = (typeof SFX_KINDS)[number];

const SFX_SYNONYMS: Record<string, SfxKind> = {
  whoosh: 'whoosh',
  swoosh: 'whoosh',
  swish: 'whoosh',
  swipe: 'whoosh',
  transition: 'whoosh',
  air: 'whoosh',
  hit: 'hit',
  impact: 'hit',
  clink: 'hit',
  clang: 'hit',
  metal: 'hit',
  ding: 'hit',
  chime: 'hit',
  slam: 'hit',
  punch: 'hit',
  click: 'click',
  tap: 'click',
  tick: 'click',
  riser: 'riser',
  build: 'riser',
  rise: 'riser',
  swell: 'riser',
};

const BANDS = { slow: [0, 90], medium: [90, 120], fast: [120, Infinity] } as const;

function bandOf(bpm: number): 'slow' | 'medium' | 'fast' {
  return bpm < BANDS.slow[1] ? 'slow' : bpm < BANDS.medium[1] ? 'medium' : 'fast';
}

/** Reads `mood:calm`, `tempo:fast` or `tempo:96`, and `kind:whoosh` tokens out of a prompt. */
export function parsePromptTags(prompt: string | undefined): PromptTags {
  const tags: PromptTags = { moods: [] };
  const text = (prompt ?? '').toLowerCase();
  const words = text
    .replace(/\b(?:mood|tempo|kind|bpm):[a-z0-9-]+/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length > 0) tags.words = words;
  for (const match of text.matchAll(/\b(mood|tempo|kind|bpm):([a-z0-9-]+)/g)) {
    const [, key, value] = match;
    if (key === 'mood') tags.moods.push(value);
    else if (key === 'kind' && (SFX_KINDS as readonly string[]).includes(value))
      tags.sfxKind = value as PromptTags['sfxKind'];
    else if (key === 'tempo' || key === 'bpm') {
      if (value === 'slow' || value === 'medium' || value === 'fast') tags.tempoBand = value;
      else if (/^\d+$/.test(value)) tags.tempoBpm = Number(value);
    }
  }
  return tags;
}

const CUE_TOLERANCE_SECONDS = 0.25;

function cueAlignment(asset: MusicAsset, cuts: readonly number[]): number {
  const cues = asset.cuePointsSeconds ?? [];
  return cuts.filter(cut => cues.some(cue => Math.abs(cue - cut) <= CUE_TOLERANCE_SECONDS)).length;
}

function scoreMusic(asset: MusicAsset, tags: PromptTags, cuts: readonly number[]): number {
  const words = new Set(tags.words);
  let score = tags.moods.filter(mood => asset.moods.includes(mood)).length * 4;
  score += asset.moods.filter(mood => words.has(mood) && !tags.moods.includes(mood)).length * 3;
  const known = asset.tempoBpm;
  const band = tags.tempoBand ?? tags.words?.find((w): w is 'slow' | 'medium' | 'fast' => Object.hasOwn(BANDS, w));
  if (known !== undefined && band && bandOf(known) === band) score += 2;
  if (known !== undefined && tags.tempoBpm !== undefined)
    score += Math.max(0, 2 - Math.abs(known - tags.tempoBpm) / 20);
  // Cue alignment only breaks ties between beds the tags rate equally.
  return score + Math.min(cueAlignment(asset, cuts), 3) * 0.1;
}

function scoreSfx(asset: SfxAsset, tags: PromptTags): number {
  let score = tags.sfxKind && asset.sfxKind === tags.sfxKind ? 4 : 0;
  score += tags.moods.filter(mood => asset.moods?.includes(mood)).length;
  const words = tags.words ?? [];
  if (!tags.sfxKind && words.some(word => SFX_SYNONYMS[word] === asset.sfxKind)) score += 4;
  const descriptors = new Set([...asset.id.split('-'), ...(asset.moods ?? [])]);
  score += words.filter(word => descriptors.has(word) && !tags.moods.includes(word)).length;
  return score;
}

/** Best-scoring asset of `kind`, ties broken by id so a pick is repeatable. Undefined when none of that kind exists. */
export function selectAsset(
  assets: readonly AudioAsset[],
  kind: 'music' | 'sfx',
  tags: PromptTags,
  cuts: readonly number[] = []
): AudioAsset | undefined {
  const candidates = assets.filter(asset => asset.kind === kind);
  // A requested sound-effect kind is a requirement, not a preference.
  const pool =
    kind === 'sfx' && tags.sfxKind
      ? candidates.filter(asset => asset.kind === 'sfx' && asset.sfxKind === tags.sfxKind)
      : candidates;
  let best: { asset: AudioAsset; score: number } | undefined;
  for (const asset of pool) {
    const score = asset.kind === 'music' ? scoreMusic(asset, tags, cuts) : scoreSfx(asset, tags);
    if (!best || score > best.score || (score === best.score && asset.id < best.asset.id)) best = { asset, score };
  }
  return best?.asset;
}
