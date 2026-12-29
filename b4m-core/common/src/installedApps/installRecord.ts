import { z } from 'zod';
import { AppIdSchema } from './appId';
import { AppContentHashSchema } from './bundle';
import { AppManifestSchema } from './manifest';
import { AppCapabilityRequestSchema, AppGrantedCapabilitySchema } from './capabilities';
import {
  ArtifactIdStringSchema,
  ArtifactVersionNumberSchema,
  IsoTimestampSchema,
  ObjectIdStringSchema,
  hasUniqueKeys,
} from './primitives';

// Strict shapes: what the server writes and validates. A client reads them through
// readInstalledAppForClient (clientRead.ts), which tolerates values a newer server adds.

/** Longest icon accepted, in UTF-16 units; enough for a joined emoji sequence. */
export const APP_ICON_MAX_LENGTH = 16;

/** Who made a change to an install. */
export const AppActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), user_id: ObjectIdStringSchema }),
  z.object({ kind: z.literal('org_admin'), user_id: ObjectIdStringSchema }),
  z.object({ kind: z.literal('system') }),
]);

export type AppActor = z.infer<typeof AppActorSchema>;

/** One capability the user approved, who approved it, and the bundle they reviewed. */
export const AppCapabilityGrantSchema = z.object({
  capability: AppGrantedCapabilitySchema,
  granted_at: IsoTimestampSchema,
  granted_by: AppActorSchema,
  bundle_hash: AppContentHashSchema,
});

export type AppCapabilityGrant = z.infer<typeof AppCapabilityGrantSchema>;

/** A request the user turned down, kept so the same request is not asked again on every update. */
export const AppCapabilityDeclineSchema = z.object({
  capability: AppCapabilityRequestSchema,
  declined_at: IsoTimestampSchema,
  bundle_hash: AppContentHashSchema,
});

export type AppCapabilityDecline = z.infer<typeof AppCapabilityDeclineSchema>;

export const APP_DISABLE_REASONS = [
  /** The install's organization turned the installed-apps feature off. */
  'organization_setting',
  /** The platform turned installed apps (or artifacts) off. */
  'platform_setting',
  /** The owner can no longer read the artifact (for example, they left the organization). */
  'access_lost',
  /** An organization admin paused the install. */
  'org_admin_request',
] as const;

export const APP_REVOKE_REASONS = [
  'user_request',
  'org_admin_request',
  /** The pinned artifact was deleted. */
  'artifact_deleted',
  /** Revoked by the platform, for example for a policy violation. */
  'policy',
] as const;

/**
 * `active` launches. `disabled` is reversible: the install comes back when the condition ends.
 * `revoked` is terminal; the record stays so every device can see it and remove the app.
 */
export const InstalledAppStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('active') }),
  z.object({
    state: z.literal('disabled'),
    reason: z.enum(APP_DISABLE_REASONS),
    disabled_at: IsoTimestampSchema,
    disabled_by: AppActorSchema,
  }),
  z.object({
    state: z.literal('revoked'),
    reason: z.enum(APP_REVOKE_REASONS),
    revoked_at: IsoTimestampSchema,
    revoked_by: AppActorSchema,
  }),
]);

export type InstalledAppStatus = z.infer<typeof InstalledAppStatusSchema>;
export type InstalledAppState = InstalledAppStatus['state'];

const ONE_PER_KIND = 'Each capability kind may appear at most once';

/**
 * The server's record of one installed app; desktop only caches it. Personal and organization
 * installs share this shape: `organization_id` is null for a personal install. The record pins an
 * artifact version and the bundle built from it; an update moves both together.
 */
export const InstalledAppSchema = z
  .object({
    app_id: AppIdSchema,
    owner_id: ObjectIdStringSchema,
    organization_id: ObjectIdStringSchema.nullable(),
    artifact_id: ArtifactIdStringSchema,
    artifact_version: ArtifactVersionNumberSchema,
    bundle_hash: AppContentHashSchema,
    /** The pinned manifest's name, so a list renders without fetching bundles. */
    name: AppManifestSchema.shape.name,
    /** The pinned manifest's description, so a rebuild of the pinned version reproduces its hash. */
    description: AppManifestSchema.shape.description,
    /**
     * The emoji the user chose at install; absent means the host draws a default. Not part of the
     * bundle. Looser than the request rule so a client still reads an icon a newer server allows.
     */
    icon: z.string().min(1).max(APP_ICON_MAX_LENGTH).optional(),
    grants: z
      .array(AppCapabilityGrantSchema)
      .refine(grants => hasUniqueKeys(grants, grant => grant.capability.kind), ONE_PER_KIND),
    declined: z
      .array(AppCapabilityDeclineSchema)
      .refine(declines => hasUniqueKeys(declines, decline => decline.capability.kind), ONE_PER_KIND),
    status: InstalledAppStatusSchema,
    created_at: IsoTimestampSchema,
    updated_at: IsoTimestampSchema,
  })
  .refine(
    record => {
      const grantedKinds = new Set(record.grants.map(grant => grant.capability.kind));
      return record.declined.every(decline => !grantedKinds.has(decline.capability.kind));
    },
    { message: 'A capability kind cannot be both granted and declined', path: ['declined'] }
  );

export type InstalledApp = z.infer<typeof InstalledAppSchema>;
