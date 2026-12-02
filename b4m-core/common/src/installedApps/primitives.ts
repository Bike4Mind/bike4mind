import { z } from 'zod';

// Internal to installedApps; not re-exported, so the package barrel stays free of generic names.

export const ObjectIdStringSchema = z.string().regex(/^[a-f0-9]{24}$/i, 'Not a valid id');

/** Artifact versions are positive integers (see ArtifactTypes `version`). */
export const ArtifactVersionSchema = z.int().positive();

/** Wire timestamps are ISO 8601 strings with an offset. */
export const IsoTimestampSchema = z.iso.datetime({ offset: true });
