import { defineEndpoint } from '../defineEndpoint';
import { ApiErrorSchema } from '../../schemas/chat';
import { PaginationQuerySchema } from '../../schemas/pagination';
import {
  AppBundleFetchResponseSchema,
  InstallAppRequestSchema,
  InstalledAppAvailabilityQuerySchema,
  InstalledAppAvailabilitySchema,
  InstalledAppIdParamSchema,
  InstalledAppListResponseSchema,
} from '../../installedApps/api';
import { InstalledAppSchema } from '../../installedApps/installRecord';

/**
 * Installed apps: an HTML or React artifact installed from the desktop app as a standalone app.
 * Registered in CONTRACTS and served by apps/client/pages/api/v1/installed-apps/.
 */

const JWT_ONLY_NOTE =
  'Authenticate with a JWT access token only: installing and running apps is a signed-in ' +
  'desktop feature, and API keys cannot call it. ';

// Artifact ids are minted strings (createArtifactId), not ObjectIds. Artifacts declare no
// capability requests yet, so the only grant list the server accepts today is empty.
const INSTALL_EXAMPLE = {
  artifact_id: 'artifact_react_pomodoro-timer_1764547200000_1',
  artifact_version: 3,
  grants: [],
};

export const installAppContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/installed-apps',
  operationId: 'installApp',
  summary: 'Install an artifact as an app',
  description:
    'Installs one version of an HTML or React artifact as an app for the caller and builds its ' +
    'bundle. The install pins `artifact_version`; later versions never replace it without a new ' +
    'consent. `name` and `icon` (a single emoji) override the artifact title and the default ' +
    'initial. `grants` lists the capabilities the user approved, and each must be one the ' +
    "bundle's manifest requests, and every request left out is recorded as declined. An install " +
    "belongs to the caller's organization when the artifact does, and is personal otherwise. " +
    'Building the bundle happens inside this call: a version that cannot be built is a `422`, and ' +
    'a build that fails for a server-side reason is a `500`. ' +
    JWT_ONLY_NOTE,
  tags: ['Artifacts'],
  auth: 'jwtOnly',
  request: InstallAppRequestSchema,
  requestExample: INSTALL_EXAMPLE,
  responses: {
    201: { description: 'The new install.', schema: InstalledAppSchema },
    400: {
      description: "`grants` includes a capability the bundle's manifest does not request.",
      schema: ApiErrorSchema,
    },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    403: {
      description:
        'Installed apps are turned off for the scope the install would belong to (the platform, or ' +
        "the artifact's organization), or a requested capability needs an artifact the caller owns " +
        "or that belongs to the caller's organization.",
      schema: ApiErrorSchema,
    },
    404: { description: 'No artifact with that id and version is visible to the caller.', schema: ApiErrorSchema },
    409: {
      description:
        'The caller already has an install of this artifact that is not revoked. A disabled ' +
        'install counts: it comes back when its condition ends, so a second one would split the ' +
        "app's data. Also returned when the caller already has the maximum number of live installs.",
      schema: ApiErrorSchema,
    },
    422: {
      description:
        'The body is invalid, or the artifact version cannot be built into an app bundle (for ' +
        'example, its code does not compile).',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: '<access_token>', streaming: false, body: INSTALL_EXAMPLE },
});

export const listInstalledAppsContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/installed-apps',
  operationId: 'listInstalledApps',
  summary: 'List installed apps',
  description:
    "Lists the caller's installs in every state (active, disabled and revoked), newest first, so " +
    'a desktop client can reconcile its local cache. ' +
    JWT_ONLY_NOTE,
  tags: ['Artifacts'],
  auth: 'jwtOnly',
  queryParams: PaginationQuerySchema,
  responses: {
    200: { description: 'One page of installs.', schema: InstalledAppListResponseSchema },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    422: { description: 'The page cursor is invalid.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const revokeInstalledAppContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/installed-apps/{appId}',
  operationId: 'revokeInstalledApp',
  summary: 'Revoke an installed app',
  description:
    'Revokes an install. Revoking is terminal and idempotent: the record stays, in the `revoked` ' +
    'state, so every device can see it and remove the app. The owner can revoke their own ' +
    'install; an organization admin can revoke any install in the organization. ' +
    JWT_ONLY_NOTE,
  tags: ['Artifacts'],
  auth: 'jwtOnly',
  pathParams: InstalledAppIdParamSchema,
  responses: {
    200: { description: 'The install, now revoked.', schema: InstalledAppSchema },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    404: { description: 'No install with that id is visible to the caller.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const getInstalledAppBundleContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/installed-apps/{appId}/bundle',
  operationId: 'getInstalledAppBundle',
  summary: "Get an installed app's bundle",
  description:
    'Returns the immutable bundle the install pins: its descriptor (manifest, per-file hashes) and ' +
    'short-lived download URLs for its files. The URLs serve bytes as attachments, not pages; ' +
    'verify each file against its hash and serve it with its descriptor content type. ' +
    JWT_ONLY_NOTE,
  tags: ['Artifacts'],
  auth: 'jwtOnly',
  pathParams: InstalledAppIdParamSchema,
  responses: {
    200: { description: 'The bundle and where to download its files.', schema: AppBundleFetchResponseSchema },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    403: {
      description: 'The install is revoked or disabled, or installed apps are turned off for its scope.',
      schema: ApiErrorSchema,
    },
    404: { description: 'No install with that id is visible to the caller.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const getInstalledAppAvailabilityContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/installed-apps/availability',
  operationId: 'getInstalledAppAvailability',
  summary: 'Check whether an artifact can be installed',
  description:
    'Answers whether the installed apps setting lets the caller install this artifact, for the ' +
    "scope the install would belong to (the artifact's organization for a member, otherwise the " +
    'platform). An artifact the caller cannot read answers `false`. It does not check the ' +
    'artifact type or existing installs, so an install can still be refused. ' +
    JWT_ONLY_NOTE,
  tags: ['Artifacts'],
  auth: 'jwtOnly',
  queryParams: InstalledAppAvailabilityQuerySchema,
  responses: {
    200: { description: 'Whether Install should be offered.', schema: InstalledAppAvailabilitySchema },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    422: { description: '`artifact_id` is missing or invalid.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const INSTALLED_APP_CONTRACTS = [
  installAppContract,
  listInstalledAppsContract,
  revokeInstalledAppContract,
  getInstalledAppBundleContract,
  getInstalledAppAvailabilityContract,
] as const;
