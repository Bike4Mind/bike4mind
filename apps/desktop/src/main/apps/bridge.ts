import {
  APP_BRIDGE_API_VERSION,
  APP_BRIDGE_METHODS,
  APP_BRIDGE_SUPPORTED_API_VERSIONS,
  AppBridgeRequestSchema,
  appBridgeFailure,
  appBridgeMethodsFor,
  appBridgeSuccess,
  negotiateAppBridgeApiVersion,
  type AppBridgeAppInfoResultSchema,
  type AppBridgeResponse,
  type AppCapabilityKind,
  type AppId,
} from '@bike4mind/common';
import { z } from 'zod';

export type AppBridgeAppInfo = z.infer<typeof AppBridgeAppInfoResultSchema>;

export type AppBridgeContext = {
  /** What `app.info` answers for a running app, or null when it is not running. */
  appInfo(appId: AppId): AppBridgeAppInfo | null;
};

/** Thrown for a call that has no app behind it; the page's promise rejects without a body. */
export class AppBridgeCallerRejected extends Error {
  constructor() {
    super('Not an installed app');
    this.name = 'AppBridgeCallerRejected';
  }
}

// Just enough of an envelope to address an error reply to; anything less gets a placeholder.
const AddressableSchema = z.object({ apiVersion: z.int().min(1), id: z.string().min(1).max(64) });
const NamedMethodSchema = z.object({ method: z.string() });

/**
 * Answer one `window.b4m` request. `caller` is the app main resolved from the sending frame
 * (AppIdentityRegistry.resolveCaller); the message is validated against the contract and nothing
 * in it says which app is calling.
 */
export function handleAppBridgeRequest(
  caller: AppId | null,
  message: unknown,
  context: AppBridgeContext
): AppBridgeResponse {
  if (caller === null) throw new AppBridgeCallerRejected();

  const addressable = AddressableSchema.safeParse(message);
  const address = addressable.success ? addressable.data : { apiVersion: APP_BRIDGE_API_VERSION, id: 'invalid' };

  const parsed = AppBridgeRequestSchema.safeParse(message);
  if (!parsed.success) {
    const named = NamedMethodSchema.safeParse(message);
    if (named.success && !Object.hasOwn(APP_BRIDGE_METHODS, named.data.method)) {
      return appBridgeFailure(address, 'unknown_method', `Unknown method: ${named.data.method.slice(0, 100)}`);
    }
    return appBridgeFailure(address, 'invalid_request', 'The request does not match the bridge protocol');
  }
  const request = parsed.data;

  const info = context.appInfo(caller);
  if (!info) return appBridgeFailure(request, 'internal', 'The app is not running');
  const grantedKinds = new Set<AppCapabilityKind>(info.grantedCapabilities.map(capability => capability.kind));

  // The handshake is how a page learns the version; every other envelope must already use one.
  if (request.method !== 'bridge.handshake' && !APP_BRIDGE_SUPPORTED_API_VERSIONS.includes(request.apiVersion)) {
    return appBridgeFailure(request, 'unsupported_api_version', `API version ${request.apiVersion} is not supported`);
  }
  const needed = APP_BRIDGE_METHODS[request.method].capability;
  if (needed !== null && !grantedKinds.has(needed)) {
    return appBridgeFailure(request, 'capability_not_granted', `${request.method} needs ${needed}`);
  }

  try {
    switch (request.method) {
      case 'bridge.handshake': {
        const apiVersion = negotiateAppBridgeApiVersion(APP_BRIDGE_SUPPORTED_API_VERSIONS, request.params.apiVersions);
        if (apiVersion === null) {
          return appBridgeFailure(request, 'unsupported_api_version', 'No bridge API version in common');
        }
        return appBridgeSuccess(request, { apiVersion, methods: appBridgeMethodsFor(grantedKinds) });
      }
      case 'app.info':
        return appBridgeSuccess(request, info);
    }
  } catch (error) {
    console.warn(`INSTALLED APPS: bridge ${request.method} failed for ${caller}: ${String(error)}`);
    return appBridgeFailure(request, 'internal', 'The host could not answer');
  }
}
