import { z } from 'zod';
import { AppBundlePathSchema, AppManifestSchema } from './manifest';
import { ArtifactIdStringSchema, ArtifactVersionNumberSchema } from './primitives';

/**
 * A content hash as `<algorithm>:<lowercase hex digest>`. Only sha256 today; the prefix lets a
 * later algorithm be added without ambiguity.
 */
export const AppContentHashSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, 'Content hash must be sha256:<64 hex chars>');
export type AppContentHash = z.infer<typeof AppContentHashSchema>;

/** Version of the bundle descriptor format, independent of the manifest and bridge versions. */
export const APP_BUNDLE_FORMAT_VERSION = 1;
export const APP_BUNDLE_MAX_FILES = 1000;

export const AppBundleFileSchema = z.object({
  path: AppBundlePathSchema,
  size: z.int().nonnegative(),
  hash: AppContentHashSchema,
  content_type: z.string().min(1).max(255),
});

export type AppBundleFile = z.infer<typeof AppBundleFileSchema>;

/**
 * An immutable app bundle built from one pinned artifact version. `hash` identifies the bundle
 * by content (computeAppBundleHash over manifest and files; artifact id and version are not part
 * of it), and is how installs and grants reference it.
 */
export const AppBundleDescriptorSchema = z
  .object({
    format_version: z.literal(APP_BUNDLE_FORMAT_VERSION),
    hash: AppContentHashSchema,
    artifact_id: ArtifactIdStringSchema,
    artifact_version: ArtifactVersionNumberSchema,
    manifest: AppManifestSchema,
    files: z.array(AppBundleFileSchema).min(1).max(APP_BUNDLE_MAX_FILES),
  })
  .superRefine((bundle, ctx) => {
    const paths = new Set<string>();
    bundle.files.forEach((file, index) => {
      if (paths.has(file.path)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate bundle path: ${file.path}`,
          path: ['files', index, 'path'],
        });
      }
      paths.add(file.path);
    });
    const { entry, icon } = bundle.manifest;
    if (!paths.has(entry)) {
      ctx.addIssue({ code: 'custom', message: 'Manifest entry is not in the bundle', path: ['manifest', 'entry'] });
    }
    if (icon !== undefined && !paths.has(icon)) {
      ctx.addIssue({ code: 'custom', message: 'Manifest icon is not in the bundle', path: ['manifest', 'icon'] });
    }
  });

export type AppBundleDescriptor = z.infer<typeof AppBundleDescriptorSchema>;
