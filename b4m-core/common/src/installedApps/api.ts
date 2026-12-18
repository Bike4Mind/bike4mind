import { z } from 'zod';
import { paginatedResponseSchema } from '../schemas/pagination';
import { APP_ID_MAX_LENGTH } from './appId';
import { APP_BUNDLE_MAX_FILES, AppBundleDescriptorSchema } from './bundle';
import { AppGrantedCapabilitySetSchema } from './capabilities';
import { InstalledAppSchema } from './installRecord';
import { AppBundlePathSchema } from './manifest';
import { ArtifactIdStringSchema, ArtifactVersionNumberSchema, IsoTimestampSchema } from './primitives';

// Request and response bodies for the installed-apps endpoints (installedApps.contract.ts).

export const InstallAppRequestSchema = z.object({
  artifact_id: ArtifactIdStringSchema,
  /** The version the user reviewed; the install pins it and never silently moves to a later one. */
  artifact_version: ArtifactVersionNumberSchema,
  /**
   * The capabilities the user approved, with the scopes they chose. Each must cover a request in
   * the pinned bundle's manifest; the server records every other request as declined.
   */
  grants: AppGrantedCapabilitySetSchema,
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
    downloads: z
      .array(z.object({ path: AppBundlePathSchema, url: z.url({ protocol: /^https$/ }) }))
      .max(APP_BUNDLE_MAX_FILES),
    expires_at: IsoTimestampSchema,
  })
  .refine(
    ({ bundle, downloads }) => {
      const downloadPaths = new Set(downloads.map(download => download.path));
      return (
        downloadPaths.size === downloads.length &&
        downloads.length === bundle.files.length &&
        bundle.files.every(file => downloadPaths.has(file.path))
      );
    },
    { message: 'Downloads must list each bundle file exactly once', path: ['downloads'] }
  );

export type AppBundleFetchResponse = z.infer<typeof AppBundleFetchResponseSchema>;
