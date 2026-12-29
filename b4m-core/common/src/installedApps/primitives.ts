import { z } from 'zod';
import { ArtifactIdParamSchema } from '../schemas/artifactPublic';

// Internal to installedApps; not re-exported, so the package barrel stays free of generic names.

export const ObjectIdStringSchema = z.string().regex(/^[a-f0-9]{24}$/, 'Not a valid id');

/** C0 controls and DEL. */
export function hasControlCharacter(text: string): boolean {
  return Array.from(text).some(char => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

/**
 * An artifact's `id` as stored (ArtifactModel.id), e.g. `artifact_<type>_<identifier>_<ms>_<n>`
 * from createArtifactId in utils/artifactHelpers.ts. Not an ObjectId, and legacy ids vary, so only
 * the length bound of the public artifact API's id (ArtifactIdParamSchema) applies, plus no control
 * characters and not blank. BaseArtifactSchema in schemas/artifacts.ts says uuid, which minted ids
 * are not. The shape proves nothing: servers still look the artifact up and check read access.
 */
export const ArtifactIdStringSchema = ArtifactIdParamSchema.shape.id
  .regex(/\S/, 'Artifact id must not be blank')
  .refine(id => !hasControlCharacter(id), 'Artifact id must not contain control characters');

/** Artifact versions are positive integers (see ArtifactTypes `version`). */
export const ArtifactVersionNumberSchema = z.int().positive();

/** Wire timestamps are ISO 8601 strings with an offset. */
export const IsoTimestampSchema = z.iso.datetime({ offset: true });

/** True when no two items share a key; linear in the list length. */
export function hasUniqueKeys<T>(items: readonly T[], key: (item: T) => string): boolean {
  return new Set(items.map(key)).size === items.length;
}
