import { z } from 'zod';
import { paginatedResponseSchema } from '../schemas/pagination';
import { APP_ID_MAX_LENGTH } from './appId';
import { AppBundleDescriptorSchema } from './bundle';
import { AppCapabilitySetSchema } from './capabilities';
import { AppBundlePathSchema } from './manifest';
import { ArtifactVersionSchema, IsoTimestampSchema, ObjectIdStringSchema } from './primitives';
import { InstalledAppSchema } from './installRecord';

// Request and response bodies for the installed-apps endpoints (installedApps.contract.ts).

export const InstallAppRequestSchema = z.object({
  artifact_id: ObjectIdStringSchema,
  /** The version the user reviewed; the install pins it and never silently moves to a later one. */
  artifact_version: ArtifactVersionSchema,
  /** The capabilities the user approved. Each must be one the pinned bundle's manifest requests. */
  grants: AppCapabilitySetSchema,
});

export type InstallAppRequest = z.infer<typeof InstallAppRequestSchema>;

// Lenient on shape so an unknown id is a 404 from the handler rather than a validation error.
export const InstalledAppIdParamSchema = z.object({
  appId: z.string().min(1).max(APP_ID_MAX_LENGTH),
});

export const InstalledAppListResponseSchema = paginatedResponseSchema(InstalledAppSchema);
export type InstalledAppListResponse = z.infer<typeof InstalledAppListResponseSchema>;

/**
 * Where to download each bundle file. URLs are short-lived; a client verifies every download
 * against the file's hash in `bundle.files` before serving it.
 */
export const AppBundleFetchResponseSchema = z
  .object({
    bundle: AppBundleDescriptorSchema,
    downloads: z.array(z.object({ path: AppBundlePathSchema, url: z.url({ protocol: /^https?$/ }) })),
    expires_at: IsoTimestampSchema,
  })
  .refine(
    ({ bundle, downloads }) =>
      downloads.length === bundle.files.length &&
      bundle.files.every(file => downloads.some(download => download.path === file.path)),
    { message: 'Downloads must list exactly the bundle files', path: ['downloads'] }
  );

export type AppBundleFetchResponse = z.infer<typeof AppBundleFetchResponseSchema>;
