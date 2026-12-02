import { z } from 'zod';

// Internal to installedApps; not re-exported, so the package barrel stays free of generic names.

export const ObjectIdStringSchema = z.string().regex(/^[a-f0-9]{24}$/, 'Not a valid id');

/** Artifact versions are positive integers (see ArtifactTypes `version`). */
export const ArtifactVersionNumberSchema = z.int().positive();

/** Wire timestamps are ISO 8601 strings with an offset. */
export const IsoTimestampSchema = z.iso.datetime({ offset: true });

/** True when no two items share a key; linear in the list length. */
export function hasUniqueKeys<T>(items: readonly T[], key: (item: T) => string): boolean {
  return new Set(items.map(key)).size === items.length;
}
