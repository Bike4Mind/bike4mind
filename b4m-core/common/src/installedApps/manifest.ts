import { z } from 'zod';
import { AppCapabilitySetSchema } from './capabilities';

/**
 * Version of the page-facing bridge protocol (`window.b4m`). The manifest records the version an
 * app was built against, and the bridge handshake negotiates it, so a host keeps serving old apps.
 * Bump only for a breaking protocol change; adding a method is not one.
 */
export const APP_BRIDGE_API_VERSION = 1;
export const AppBridgeApiVersionSchema = z.int().min(1);
export type AppBridgeApiVersion = z.infer<typeof AppBridgeApiVersionSchema>;

const MAX_BUNDLE_PATH_LENGTH = 512;
// Printable ASCII minus backslash and the URL-significant ?, # and %, so a path is its own URL path.
const BUNDLE_PATH_PATTERN = /^[\x20-\x22\x24\x26-\x3e\x40-\x5b\x5d-\x7e]+$/;

/**
 * A file path inside an app bundle, relative to the app origin root: forward slashes, no leading
 * slash, no empty, `.` or `..` segments. Served as `b4m-app://<appId>/<path>`.
 */
export const AppBundlePathSchema = z
  .string()
  .min(1)
  .max(MAX_BUNDLE_PATH_LENGTH)
  .regex(BUNDLE_PATH_PATTERN, 'Bundle path must be printable ASCII without \\, ?, # or %')
  .refine(
    path => path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..'),
    'Bundle path must be relative, with no empty, "." or ".." segments'
  );

export type AppBundlePath = z.infer<typeof AppBundlePathSchema>;

const NonBlankStringSchema = (max: number) => z.string().max(max).regex(/\S/, 'Must not be blank');

/** An app's manifest, built into its bundle from a pinned artifact version. */
export const AppManifestSchema = z.object({
  api_version: AppBridgeApiVersionSchema,
  name: NonBlankStringSchema(80),
  description: NonBlankStringSchema(500).optional(),
  /** Bundle-relative path to the app icon (SVG or PNG); absent means the host draws a default. */
  icon: AppBundlePathSchema.optional(),
  /** Bundle-relative path of the HTML document the app window opens. */
  entry: AppBundlePathSchema,
  capabilities: AppCapabilitySetSchema,
});

export type AppManifest = z.infer<typeof AppManifestSchema>;
