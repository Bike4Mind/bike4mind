import { createHash } from 'node:crypto';
import type { AudioAsset, MusicAsset, SfxAsset, SfxKind } from './manifest';
import { SFX_KINDS } from './manifest';

export type PromptTags = {
  moods: string[];
  tempoBpm?: number;
  tempoBand?: 'slow' | 'medium' | 'fast';
  sfxKind?: SfxKind;
  /** Plain words from the prompt that are not `key:value` tokens. */
  words?: string[];
};

export type SelectOptions = {
  /** Shot boundaries, in seconds, that a music bed's cue points should land on. */
  cuts?: readonly number[];
  /** Settles ties: the same seed always gives the same pick, another shot or production gives another. */
  seed?: string;
  /** Effects this production already uses; repeated only when nothing suitable is left. */
  avoid?: ReadonlySet<string>;
};

function wordTable<Group extends string>(groups: Partial<Record<Group, string>>): Map<string, Group> {
  return new Map(
    (Object.entries(groups) as [Group, string][]).flatMap(([group, words]) =>
      words.split(' ').map((word): [string, Group] => [word, group])
    )
  );
}

// Words that name a sound. They win over SCENE_WORDS, which only describe the picture.
const SOUND_WORDS = wordTable<SfxKind>({
  whoosh: 'whoosh swoosh swish whip',
  click: 'click tap tick switch toggle snap shutter',
  pop: 'pop drop plop bubble blip pluck',
  hit: 'hit impact thud thump boom slam punch knock bang clink clang clank rumble',
  chime: 'chime bell ding ting ping beep ringing ringtone jingle sparkle shimmer twinkle',
  riser: 'riser swell buildup uplifter crescendo',
  keyboard: 'keyboard keystroke keypress typewriter typing',
});

const SCENE_WORDS = wordTable<SfxKind>({
  whoosh: 'air wind transition swipe sweep slide glide fly motion move pass zoom spin scroll page paper wipe pan',
  click: 'button press cursor mouse select menu interface ui checkbox',
  pop: 'appear popup notification bounce badge icon sticker message',
  hit: 'lands landed metal wood stomp door drum heavy bold stamp',
  chime: 'logo success complete confirm win magic glass reward checkmark celebrate',
  riser: 'build rise reveal anticipation tension suspense countdown launch unveil',
  // Not "type" or "code": "a new type of shoe" and "a promo code" are not typing.
  keyboard: 'typed coding laptop write',
});

const NEIGHBOURS: Record<SfxKind, readonly SfxKind[]> = {
  whoosh: ['riser', 'pop'],
  click: ['pop', 'keyboard'],
  pop: ['click', 'chime'],
  hit: ['pop', 'whoosh'],
  chime: ['pop', 'hit'],
  riser: ['whoosh', 'chime'],
  keyboard: ['click', 'pop'],
};

// For a prompt that names no sound: typing or a riser would be out of place on an arbitrary shot.
const NEUTRAL_KINDS: readonly SfxKind[] = ['whoosh', 'pop', 'hit', 'chime'];

const MOOD_WORDS = wordTable({
  calm: 'relax relaxed relaxing peaceful gentle serene soothing quiet soft chill ambient dreamy piano',
  warm: 'heartfelt hopeful inspiring inspirational emotional tender nostalgic organic acoustic uplifting',
  corporate: 'business professional commercial optimistic positive motivational',
  upbeat: 'happy cheerful playful fun bright bouncy joyful lighthearted',
  energetic: 'dynamic driving lively dance party sporty powerful exciting hype workout house summer edm',
  electronic: 'tech techno synth synthwave modern futuristic digital sleek',
  cinematic: 'epic dramatic trailer intense heroic battle action suspense grand',
});

const BANDS = { slow: [0, 90], medium: [90, 120], fast: [120, Infinity] } as const;

function bandOf(bpm: number): 'slow' | 'medium' | 'fast' {
  return bpm < BANDS.slow[1] ? 'slow' : bpm < BANDS.medium[1] ? 'medium' : 'fast';
}

/** The word and its likely base forms, e.g. "popping" also gives "pop". */
function baseForms(word: string): string[] {
  const forms = [word, word.replace(/s$/, ''), word.replace(/(s|x|z|ch|sh)es$/, '$1')];
  const root = word.replace(/(?:ing|ed)$/, '');
  if (root !== word) forms.push(root, `${root}e`, root.replace(/(.)\1$/, '$1'));
  return forms;
}

function lookUp<Group extends string>(table: Map<string, Group>, word: string): Group | undefined {
  return baseForms(word)
    .map(form => table.get(form))
    .find(group => group !== undefined);
}

function kindFromWords(words: readonly string[]): SfxKind | undefined {
  for (const table of [SOUND_WORDS, SCENE_WORDS]) {
    for (const word of words) {
      const kind = lookUp(table, word);
      if (kind) return kind;
    }
  }
  return undefined;
}

/** Reads `mood:calm`, `tempo:fast` or `tempo:96`, and `kind:whoosh` tokens out of a prompt. */
export function parsePromptTags(prompt: string | undefined): PromptTags {
  const tags: PromptTags = { moods: [] };
  const text = (prompt ?? '').toLowerCase();
  const words = text
    .replace(/\b(?:mood|tempo|kind|bpm):[a-z0-9-]+/g, ' ')
    // "no loud whoosh" rules out the whoosh, while "not too loud whoosh" still asks for one.
    .replace(
      /\b(?:no|without)\s+(?:(?:an?|any|the)\s+)?(?:(?:loud|soft|harsh|sharp|hard|heavy|deep|big|long|short|fast|slow)\s+)+[a-z]+/g,
      ' '
    )
    .replace(/\b(?:no|not|without)\s+(?:(?:an?|any|the|too)\s+)?[a-z]+/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length > 0) tags.words = words;
  for (const match of text.matchAll(/\b(mood|tempo|kind|bpm):([a-z0-9-]+)/g)) {
    const [, key, value] = match;
    if (key === 'mood') tags.moods.push(value);
    else if (key === 'kind') {
      const kind = SFX_KINDS.find(known => known === value) ?? kindFromWords([value]);
      if (kind) tags.sfxKind = kind;
    } else if (value === 'slow' || value === 'medium' || value === 'fast') tags.tempoBand = value;
    else if (/^\d+$/.test(value)) tags.tempoBpm = Number(value);
  }
  return tags;
}

const CUE_TOLERANCE_SECONDS = 0.25;

function cueAlignment(asset: MusicAsset, cuts: readonly number[]): number {
  const cues = asset.cuePointsSeconds ?? [];
  return cuts.filter(cut => cues.some(cue => Math.abs(cue - cut) <= CUE_TOLERANCE_SECONDS)).length;
}

const withMoodGroups = (words: readonly string[]): Set<string> =>
  new Set(words.flatMap(word => [word, lookUp(MOOD_WORDS, word) ?? word]));

function scoreMusic(asset: MusicAsset, tags: PromptTags, cuts: readonly number[]): number {
  const asked = withMoodGroups(tags.moods);
  const words = withMoodGroups(tags.words ?? []);
  let score = asset.moods.filter(mood => asked.has(mood)).length * 4;
  score += asset.moods.filter(mood => words.has(mood) && !asked.has(mood)).length * 3;
  // The first mood is the bed's main one.
  if (asked.has(asset.moods[0]) || words.has(asset.moods[0])) score += 1;
  const known = asset.tempoBpm;
  const band = tags.tempoBand ?? tags.words?.find((w): w is 'slow' | 'medium' | 'fast' => Object.hasOwn(BANDS, w));
  if (known !== undefined && band && bandOf(known) === band) score += 2;
  if (known !== undefined && tags.tempoBpm !== undefined)
    score += Math.max(0, 2 - Math.abs(known - tags.tempoBpm) / 20);
  // Cue alignment only breaks ties between beds the tags rate equally.
  return score + Math.min(cueAlignment(asset, cuts), 3) * 0.1;
}

function scoreSfx(asset: SfxAsset, tags: PromptTags): number {
  const descriptors = new Set([...asset.id.split('-'), ...(asset.moods ?? [])]);
  return new Set([...tags.moods, ...(tags.words ?? [])].filter(word => descriptors.has(word))).size;
}

function best<Asset extends AudioAsset>(
  assets: readonly Asset[],
  score: (asset: Asset) => number,
  seed: string
): Asset | undefined {
  const ranked = assets.map(asset => ({
    asset,
    score: score(asset),
    order: createHash('sha256').update(`${seed}\0${asset.id}`).digest('hex'),
  }));
  ranked.sort((a, b) => b.score - a.score || (a.order < b.order ? -1 : 1));
  return ranked[0]?.asset;
}

function selectSfx(
  assets: readonly SfxAsset[],
  tags: PromptTags,
  seed: string,
  avoid: ReadonlySet<string>
): SfxAsset | undefined {
  const kind = tags.sfxKind ?? kindFromWords(tags.words ?? []);
  const tiers = kind ? [[kind], ...NEIGHBOURS[kind].map(neighbour => [neighbour])] : [NEUTRAL_KINDS];
  const pools = tiers
    .map(kinds => assets.filter(asset => kinds.includes(asset.sfxKind)))
    .filter(pool => pool.length > 0);
  if (pools.length === 0) pools.push([...assets]);
  const unused = pools.map(pool => pool.filter(asset => !avoid.has(asset.id))).find(pool => pool.length > 0);
  // Without a named sound the words describe the picture, so they say nothing about which effect fits.
  return best(unused ?? pools[0], asset => (kind ? scoreSfx(asset, tags) : 0), seed);
}

/** Best-scoring asset of `kind`, ties broken by the seed. Undefined only when the library has none of that kind. */
export function selectAsset(
  assets: readonly AudioAsset[],
  kind: 'music' | 'sfx',
  tags: PromptTags,
  { cuts = [], seed = '', avoid = new Set() }: SelectOptions = {}
): AudioAsset | undefined {
  if (kind === 'sfx') {
    return selectSfx(
      assets.filter(asset => asset.kind === 'sfx'),
      tags,
      seed,
      avoid
    );
  }
  return best(
    assets.filter(asset => asset.kind === 'music'),
    asset => scoreMusic(asset, tags, cuts),
    seed
  );
}
