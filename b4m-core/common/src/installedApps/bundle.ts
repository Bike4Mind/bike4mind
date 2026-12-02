import { z } from 'zod';
import { AppManifestSchema, AppBundlePathSchema } from './manifest';
import { ArtifactVersionSchema, ObjectIdStringSchema } from './primitives';

/**
 * A content hash as `<algorithm>:<lowercase hex digest>`. Only sha256 today; the prefix lets a
 * later algorithm be added without ambiguity.
 */
export const AppContentHashSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, 'Content hash must be sha256:<64 hex chars>');
export type AppContentHash = z.infer<typeof AppContentHashSchema>;

export const AppBundleFileSchema = z.object({
  path: AppBundlePathSchema,
  size: z.int().nonnegative(),
  hash: AppContentHashSchema,
  content_type: z.string().min(1).max(255),
});

export type AppBundleFile = z.infer<typeof AppBundleFileSchema>;

/**
 * An immutable app bundle built from one pinned artifact version. `hash` identifies the bundle
 * as a whole (manifest plus files) and is how installs reference it; each file carries its own
 * hash so a client can verify what it downloaded. How the bundle hash is derived is owned by the
 * bundle builder, which publishes it; this schema only fixes its format.
 */
export const AppBundleDescriptorSchema = z
  .object({
    hash: AppContentHashSchema,
    artifact_id: ObjectIdStringSchema,
    artifact_version: ArtifactVersionSchema,
    manifest: AppManifestSchema,
    files: z.array(AppBundleFileSchema).min(1),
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
