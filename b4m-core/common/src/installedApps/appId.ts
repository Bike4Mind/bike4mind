import { z } from 'zod';

/** Scheme every installed app is served from: one origin per app, `b4m-app://<appId>/`. */
export const APP_URL_SCHEME = 'b4m-app';
/** `URL.protocol` form of {@link APP_URL_SCHEME}. */
export const APP_URL_PROTOCOL = `${APP_URL_SCHEME}:`;

export const APP_ID_MAX_LENGTH = 63;

// One DNS label: lowercase alphanumerics and inner hyphens, 1-63 chars.
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Labels with "--" at positions 3-4 are reserved for IDNA (e.g. "xn--"); a URL parser may rewrite them.
const RESERVED_IDNA_PATTERN = /^..--/;
// The WHATWG host parser reads a last label that "ends in a number" as IPv4: all digits, or 0x + hex.
const IPV4_LOOKING_PATTERN = /^(?:[0-9]+|0x[0-9a-f]*)$/;

/**
 * An installed app's id, which is also the host of its origin. It must survive a URL host parse
 * unchanged, so it is a lowercase DNS label that no parser would rewrite as IDNA or IPv4.
 * Minted by the server; a raw ObjectId is valid unless it happens to be all digits.
 */
export const AppIdSchema = z
  .string()
  .regex(DNS_LABEL_PATTERN, 'App id must be a lowercase hostname label (a-z, 0-9, inner hyphens, 1-63 chars)')
  .refine(value => !RESERVED_IDNA_PATTERN.test(value), 'App id must not use a reserved IDNA prefix')
  .refine(value => !IPV4_LOOKING_PATTERN.test(value), 'App id must not parse as an IPv4 number')
  .brand<'AppId'>();

export type AppId = z.infer<typeof AppIdSchema>;

export function isAppId(value: unknown): value is AppId {
  return AppIdSchema.safeParse(value).success;
}

/** The app's origin with a trailing slash, e.g. `b4m-app://my-app/`. */
export function appOriginUrl(appId: AppId): string {
  return `${APP_URL_SCHEME}://${appId}/`;
}

/**
 * A URL inside the app's origin. `path` is bundle-relative; leading slashes are ignored so
 * `"/index.html"` and `"index.html"` resolve to the same URL.
 */
export function appUrl(appId: AppId, path = ''): string {
  return `${appOriginUrl(appId)}${path.replace(/^\/+/, '')}`;
}

/** The parts of a parsed URL that identify an app. A WHATWG `URL` satisfies it. */
export type AppUrlParts = {
  readonly protocol: string;
  readonly host: string;
  readonly username?: string;
  readonly password?: string;
};

/**
 * Derive the app id from a parsed URL's protocol and host. Returns null for any other scheme,
 * userinfo, a host with a port, or a host that is not a valid app id. The host is never
 * lowercased here: an uppercase host means the parser did not treat the scheme as standard, and
 * is refused rather than normalized. Never use `URL.origin` for this: it is the string "null"
 * for a non-special scheme.
 */
export function appIdFromUrlParts(parts: AppUrlParts): AppId | null {
  if (parts.protocol !== APP_URL_PROTOCOL) return null;
  if (parts.username || parts.password) return null;
  const parsed = AppIdSchema.safeParse(parts.host);
  return parsed.success ? parsed.data : null;
}

/** {@link appIdFromUrlParts} over a URL string; null when the string is not a URL. */
export function appIdFromUrl(url: string): AppId | null {
  if (!URL.canParse(url)) return null;
  return appIdFromUrlParts(new URL(url));
}
