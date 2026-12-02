import { defineEndpoint } from '../defineEndpoint';
import { EXAMPLE_RESOURCE_ID } from '../exampleIds';
import { ApiErrorSchema } from '../../schemas/chat';
import { PaginationQuerySchema } from '../../schemas/pagination';
import {
  AppBundleFetchResponseSchema,
  InstallAppRequestSchema,
  InstalledAppIdParamSchema,
  InstalledAppListResponseSchema,
} from '../../installedApps/api';
import { InstalledAppSchema } from '../../installedApps/installRecord';

/**
 * Installed apps: an HTML or React artifact installed from the desktop app as a standalone app.
 * These contracts are not in CONTRACTS yet; they are registered (and so published in the spec)
 * together with their handlers.
 */

const JWT_ONLY_NOTE =
  'Authenticate with a JWT access token only: installing and running apps is a signed-in ' +
  'desktop feature, and API keys cannot call it. ';

const INSTALL_EXAMPLE = {
  artifact_id: EXAMPLE_RESOURCE_ID,
  artifact_version: 3,
  grants: [{ kind: 'notifications' }],
};

export const installAppContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/installed-apps',
  operationId: 'installApp',
  summary: 'Install an artifact as an app',
  description:
    'Installs one version of an HTML or React artifact as an app for the caller and builds its ' +
    'bundle. The install pins `artifact_version`; later versions never replace it without a new ' +
    'consent. `grants` lists the capabilities the user approved, and each must be one the ' +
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
        'Installed apps are turned off for the organization, or a requested capability needs an ' +
        "artifact the caller owns or that belongs to the caller's organization.",
      schema: ApiErrorSchema,
    },
    404: { description: 'No artifact with that id and version is visible to the caller.', schema: ApiErrorSchema },
    409: {
      description:
        'The caller already has an install of this artifact that is not revoked. A disabled ' +
        'install counts: it comes back when its condition ends, so a second one would split the ' +
        "app's data.",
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
    'short-lived download URLs for its files. Verify each file against its hash before serving it. ' +
    JWT_ONLY_NOTE,
  tags: ['Artifacts'],
  auth: 'jwtOnly',
  pathParams: InstalledAppIdParamSchema,
  responses: {
    200: { description: 'The bundle and where to download its files.', schema: AppBundleFetchResponseSchema },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    403: { description: 'The install is revoked or disabled.', schema: ApiErrorSchema },
    404: { description: 'No install with that id is visible to the caller.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const INSTALLED_APP_CONTRACTS = [
  installAppContract,
  listInstalledAppsContract,
  revokeInstalledAppContract,
  getInstalledAppBundleContract,
] as const;
