import { z } from 'zod';
import { AppIdSchema } from './appId';
import { AppContentHashSchema } from './bundle';
import { AppCapabilitySchema } from './capabilities';
import { ArtifactVersionSchema, IsoTimestampSchema, ObjectIdStringSchema } from './primitives';

/** One capability the user approved for an install, and when. */
export const AppCapabilityGrantSchema = z.object({
  capability: AppCapabilitySchema,
  granted_at: IsoTimestampSchema,
});

export type AppCapabilityGrant = z.infer<typeof AppCapabilityGrantSchema>;

export const APP_DISABLED_REASONS = [
  /** The install's organization turned the installed-apps feature off. */
  'organization_setting',
  /** The pinned artifact was deleted or can no longer be built. */
  'artifact_unavailable',
  /** The owner can no longer read the artifact (for example, they left the organization). */
  'access_lost',
] as const;

/**
 * `active` launches; `disabled` is reversible and set by a condition outside the install;
 * `revoked` is terminal and set by the owner or an organization admin.
 */
export const InstalledAppStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('active') }),
  z.object({
    state: z.literal('disabled'),
    reason: z.enum(APP_DISABLED_REASONS),
    disabled_at: IsoTimestampSchema,
  }),
  z.object({
    state: z.literal('revoked'),
    revoked_at: IsoTimestampSchema,
    revoked_by: ObjectIdStringSchema,
  }),
]);

export type InstalledAppStatus = z.infer<typeof InstalledAppStatusSchema>;

/**
 * The server's record of one installed app; desktop only caches it. Personal and organization
 * installs share this shape: `organization_id` is null for a personal install. The record pins an
 * artifact version and the bundle built from it; an update moves both together.
 */
export const InstalledAppSchema = z.object({
  app_id: AppIdSchema,
  owner_id: ObjectIdStringSchema,
  organization_id: ObjectIdStringSchema.nullable(),
  artifact_id: ObjectIdStringSchema,
  artifact_version: ArtifactVersionSchema,
  bundle_hash: AppContentHashSchema,
  /** The pinned manifest's name, so a list renders without fetching bundles. */
  name: z.string().min(1).max(80),
  grants: z
    .array(AppCapabilityGrantSchema)
    .refine(
      grants => new Set(grants.map(grant => grant.capability.kind)).size === grants.length,
      'Each capability kind may be granted at most once'
    ),
  status: InstalledAppStatusSchema,
  created_at: IsoTimestampSchema,
  updated_at: IsoTimestampSchema,
});

export type InstalledApp = z.infer<typeof InstalledAppSchema>;
