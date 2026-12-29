import { z } from 'zod';
import { AppCapabilityRequestSetSchema } from './capabilities';

/**
 * Version of the page-facing bridge protocol (`window.b4m`). Bump only for a breaking protocol
 * change; adding a method is not one.
 *
 * Which version wins: the manifest's `api_version` is the version the app was built against and
 * decides, before launch, whether this host can run the app at all (it must support it). Once
 * running, the handshake decides the version the session uses (see negotiateAppBridgeApiVersion).
 */
export const APP_BRIDGE_API_VERSION = 1;
export const AppBridgeApiVersionSchema = z.int().min(1);
export type AppBridgeApiVersion = z.infer<typeof AppBridgeApiVersionSchema>;

/**
 * Version of the manifest format itself, independent of the bridge version. A client that meets
 * a format it does not know cannot run the app; it never guesses at the fields.
 */
export const APP_MANIFEST_VERSION = 1;

const MAX_BUNDLE_PATH_LENGTH = 512;
// Printable ASCII minus backslash and the URL-significant ?, # and %. The URL parser still
// percent-encodes some allowed characters (space, ", <, >, `, {, }, ^), so a host resolving a
// request must percent-decode the URL pathname before looking the path up in the bundle.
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

/** Longest app name, in UTF-16 units. */
export const APP_NAME_MAX_LENGTH = 80;

const NonBlankStringSchema = (max: number) => z.string().max(max).regex(/\S/, 'Must not be blank');

/** An app's manifest, built into its bundle from a pinned artifact version. */
export const AppManifestSchema = z.object({
  manifest_version: z.literal(APP_MANIFEST_VERSION),
  api_version: AppBridgeApiVersionSchema,
  name: NonBlankStringSchema(APP_NAME_MAX_LENGTH),
  description: NonBlankStringSchema(500).optional(),
  /** Bundle-relative path to the app icon (SVG or PNG); absent means the host draws a default. */
  icon: AppBundlePathSchema.optional(),
  /** Bundle-relative path of the HTML document the app window opens. */
  entry: AppBundlePathSchema,
  capabilities: AppCapabilityRequestSetSchema,
});

export type AppManifest = z.infer<typeof AppManifestSchema>;
