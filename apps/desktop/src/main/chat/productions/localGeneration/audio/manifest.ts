import { z } from 'zod';
import manifestFile from './manifest.json';

export const SFX_KINDS = ['whoosh', 'click', 'pop', 'hit', 'chime', 'riser', 'keyboard'] as const;
export type SfxKind = (typeof SFX_KINDS)[number];

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const assetShape = {
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  file: z.string().regex(/^[a-z0-9][a-z0-9._-]*\.wav$/),
  sha256,
  license: z.enum(['CC0-1.0', 'Public-Domain']),
  sourceUrl: z.string().startsWith('https://'),
  author: z.string().min(1),
  durationSeconds: z.number().positive(),
};

const musicAsset = z.object({
  ...assetShape,
  kind: z.literal('music'),
  url: z.string().startsWith('https://'),
  moods: z.array(z.string().min(1)).min(1),
  tempoBpm: z.number().positive().optional(),
  cuePointsSeconds: z.array(z.number().nonnegative()).optional(),
  /** Where a longer cut loops back to the start, for a bed whose ending fades out. */
  loopEndSeconds: z.number().positive().optional(),
});

const sfxAsset = z.object({
  ...assetShape,
  kind: z.literal('sfx'),
  /** Absent for an effect that ships with the app (vendor/local-sfx). */
  url: z.string().startsWith('https://').optional(),
  /** The file at `sourceUrl` a shipped effect was cut from. */
  sourceFile: z.string().min(1).optional(),
  sfxKind: z.enum(SFX_KINDS),
  moods: z.array(z.string().min(1)).optional(),
});

const audioAsset = z.discriminatedUnion('kind', [musicAsset, sfxAsset]);

export const audioManifestSchema = z.object({
  version: z.literal(1),
  assets: z.array(audioAsset),
});

export type AudioManifest = z.infer<typeof audioManifestSchema>;
export type AudioAsset = z.infer<typeof audioAsset>;
export type MusicAsset = z.infer<typeof musicAsset>;
export type SfxAsset = z.infer<typeof sfxAsset>;

export function parseAudioManifest(raw: unknown): AudioManifest {
  const manifest = audioManifestSchema.parse(raw);
  const ids = new Set<string>();
  for (const asset of manifest.assets) {
    if (ids.has(asset.id)) throw new Error(`Duplicate audio asset id: ${asset.id}`);
    ids.add(asset.id);
  }
  return manifest;
}

export const bundledAudioManifest: AudioManifest = parseAudioManifest(manifestFile);
