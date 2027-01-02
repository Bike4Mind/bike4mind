/**
 * Known first-party clients for the OAuth 2.0 device authorization flow
 * (RFC 8628). `client_id` is an allowlist gate, not free input: the device
 * routes (apps/client/pages/api/oauth/device/*, oauth/refresh.ts) all parse it
 * against this list, so a client absent here cannot authenticate at all.
 *
 * Must stay in sync with the id each client actually sends. The one client that
 * lives in this repo is packages/cli/src/auth/OAuthClient.ts, which types its
 * own id as OAuthDeviceClientId so a rename here fails its build; clients kept
 * outside this repo have no such check, so removing an id here locks them out.
 */
export const OAUTH_DEVICE_CLIENT_IDS = ['b4m-cli', 'b4m-desktop', 'b4m-host'] as const;

export type OAuthDeviceClientId = (typeof OAUTH_DEVICE_CLIENT_IDS)[number];

export function isOAuthDeviceClientId(value: unknown): value is OAuthDeviceClientId {
  return (OAUTH_DEVICE_CLIENT_IDS as readonly unknown[]).includes(value);
}

/**
 * The headless remote host (apps/desktop/src/host). It signs in on its own machine with the
 * device flow, under its own id so a host session can be told apart from a Desktop app and
 * revoked separately.
 */
export const HOST_DEVICE_CLIENT_ID: OAuthDeviceClientId = 'b4m-host';

/** The Desktop app's own session (apps/desktop), as opposed to the web view it opens. */
export const DESKTOP_DEVICE_CLIENT_ID: OAuthDeviceClientId = 'b4m-desktop';

/**
 * How a DeviceAuthorization row created before `clientId` was persisted must be
 * read. The CLI was the only client that existed then, and such rows expire
 * within the 10-minute TTL of the deploy that added the field.
 */
export const LEGACY_DEVICE_CLIENT_ID: OAuthDeviceClientId = 'b4m-cli';

const DISPLAY_NAMES: Record<OAuthDeviceClientId, string> = {
  'b4m-cli': 'B4M CLI',
  'b4m-desktop': 'B4M Desktop',
  'b4m-host': 'B4M Host',
};

/**
 * What the browser approval screen calls a client. A raw slug is not consent
 * copy: the user is being asked to trust this thing by name. Unknown ids fall
 * through to the slug rather than a guess.
 */
export function oauthClientDisplayName(clientId: string): string {
  return DISPLAY_NAMES[clientId as OAuthDeviceClientId] ?? clientId;
}

/**
 * The first-party native app's client id. It uses the authorization-code + PKCE flow, not the
 * device flow above, so it is deliberately not a member of OAUTH_DEVICE_CLIENT_IDS. The same
 * sync rule applies: the native app lives outside this repo and has no build-time check, so this
 * must stay equal to the id it actually sends. The row itself is seeded by
 * packages/scripts/migrate/migrations/20260921236950_ensure-first-party-native-oauth-client.ts.
 */
export const NATIVE_OAUTH_CLIENT_ID = 'b4m-ios-app';

/**
 * The native app's development client: same app, a private-use scheme redirect
 * (`com.bike4mind.app://auth-callback`, RFC 8252) instead of the claimed https link, so unsigned
 * development builds can sign in. Any app can claim a custom scheme, and first-party clients skip
 * consent, so this client exists on non-production stages only. Seeded by
 * packages/scripts/migrate/migrations/20260921236951_ensure-native-dev-oauth-client.ts.
 */
export const NATIVE_DEV_OAUTH_CLIENT_ID = 'b4m-ios-app-dev';

/**
 * The Android app's release client: authorization-code + PKCE like NATIVE_OAUTH_CLIENT_ID, with a
 * verified App Link redirect (https://app.bike4mind.com/android/auth-callback) backed by
 * /.well-known/assetlinks.json. Android debug builds reuse NATIVE_DEV_OAUTH_CLIENT_ID. Same sync
 * rule: the app lives in apps/android with no build-time check against this value. Seeded by
 * packages/scripts/migrate/migrations/20260921236952_ensure-android-oauth-client.ts.
 */
export const ANDROID_OAUTH_CLIENT_ID = 'b4m-android-app';

/** Every first-party native app client id (iOS release, iOS/Android development, Android release). */
export const NATIVE_APP_OAUTH_CLIENT_IDS = [
  NATIVE_OAUTH_CLIENT_ID,
  NATIVE_DEV_OAUTH_CLIENT_ID,
  ANDROID_OAUTH_CLIENT_ID,
] as const;

const MAX_SOURCE_SLUG_LENGTH = 64;
const OAUTH_CLIENT_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Whether a caller-supplied value can be an OAuth client id. Ids are logged on the
 * attribution path, so anything outside this charset (CR/LF included) is refused outright.
 */
export function isOAuthClientIdShape(value: unknown): value is string {
  return typeof value === 'string' && OAUTH_CLIENT_ID_SHAPE.test(value);
}

// Attribution only, and self-assertable: any new account can name any active client at signup.
// So the namespace never grants access: isOAuthSourceTag is refused in admin-configured gates
// (lake requiredUserTag/requiredEntitlement, model allowedUserTags/allowedEntitlements) and
// dropped before user tags pass through as entitlement keys (entitlementsForTags, briefcase) or
// into the lake access context (buildDataLakeAccessContext).
export const OAUTH_SOURCE_TAG_PREFIX = 'source:';

export function isOAuthSourceTag(tag: string): boolean {
  return tag.trim().toLowerCase().startsWith(OAUTH_SOURCE_TAG_PREFIX);
}

/**
 * The attribution slug for a registered OAuth client, used as the `source:<slug>` user tag.
 * Recovered from the id minted by generateOAuthClientId
 * (packages/database/src/models/auth/oauthClientAdmin.ts), whose b4m_<slug>_<8 hex> shape
 * must stay in sync with the pattern here. Two clients registered under the same name share a slug.
 */
export function oauthClientSourceSlug(clientId: string): string {
  const minted = /^b4m_(.+)_[0-9a-f]{8}$/.exec(clientId);
  if (minted) return minted[1];
  return clientId
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, MAX_SOURCE_SLUG_LENGTH);
}

/**
 * The client_id of an in-app /oauth/authorize return path, or undefined for anything else.
 * Only a same-origin relative path is accepted, so an absolute or protocol-relative
 * redirectTo never yields an id.
 */
export function clientIdFromAuthorizeRedirect(redirectTo: unknown): string | undefined {
  if (typeof redirectTo !== 'string' || !redirectTo.startsWith('/') || redirectTo.startsWith('//')) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(redirectTo, 'http://local');
  } catch {
    return undefined;
  }
  if (url.origin !== 'http://local' || url.pathname !== '/oauth/authorize') return undefined;
  const ids = url.searchParams.getAll('client_id');
  if (ids.length !== 1) return undefined;
  const [id] = ids;
  return isOAuthClientIdShape(id) ? id : undefined;
}

/** Lets a federated app's server ask /api/oauth/federated-admin whether its user is a B4M admin. */
export const FEDERATED_ADMIN_STATUS_SCOPE = 'federated:admin-status';

/** Releases the `roles` claim: the user's role keys for the requesting relying-party app only. */
export const OAUTH_ROLES_SCOPE = 'roles';

// Default allowedScopes at registration (createOAuthClient); a federated client also gets the federated defaults.
export const OAUTH_IDENTITY_SCOPES = ['openid', 'email', 'profile'] as const;
export const OAUTH_FEDERATED_DEFAULT_SCOPES = ['ai:generate', 'me:read'] as const;

// ApiKeyScope.FUNCTIONS_INVOKE and FUNCTIONS_AUTHOR, which the AI-token exchange (pages/api/oauth/ai-token.ts)
// mints beside the chat scopes on its key.
export const OAUTH_FUNCTIONS_SCOPES = ['functions:invoke', 'functions:author'] as const;

// Never part of a registration's default allowedScopes: each is granted to a client deliberately,
// one client at a time.
export const OAUTH_OPT_IN_SCOPES = [FEDERATED_ADMIN_STATUS_SCOPE, ...OAUTH_FUNCTIONS_SCOPES] as const;

// Scopes an admin can grant to a client; shared by the admin edit form and updateOAuthClient.
export const OAUTH_CLIENT_SCOPES = [
  ...OAUTH_IDENTITY_SCOPES,
  ...OAUTH_FEDERATED_DEFAULT_SCOPES,
  ...OAUTH_OPT_IN_SCOPES,
] as const;

export const isOAuthClientScope = (scope: string): boolean =>
  (OAUTH_CLIENT_SCOPES as readonly string[]).includes(scope);
export const isOptInScope = (scope: string): boolean => (OAUTH_OPT_IN_SCOPES as readonly string[]).includes(scope);

/** Entries of `scopes` that are not opt-in scopes; empty when every one may be granted. */
export function nonOptInScopes(scopes: readonly string[]): string[] {
  return scopes.filter(s => !isOptInScope(s));
}
