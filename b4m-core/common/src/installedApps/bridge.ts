import { z } from 'zod';
import { AppIdSchema } from './appId';
import { AppGrantedCapabilitySetSchema, type AppCapabilityKind } from './capabilities';
import { APP_BRIDGE_API_VERSION, AppBridgeApiVersionSchema, AppManifestSchema } from './manifest';
import { ArtifactIdStringSchema, ArtifactVersionNumberSchema } from './primitives';

/**
 * The page-facing bridge (`window.b4m`): request, response, progress and event envelopes between
 * an app page and the host. Field names are camelCase because the page is JavaScript.
 *
 * The envelopes carry no identity the host may trust. The host derives the calling app from the
 * sending frame's origin (see appIdFromUrlParts), never from a message field.
 *
 * Adding a method: give it params and result schemas, add it to the request and success unions
 * below and to APP_BRIDGE_METHODS (the compiler checks the last against the request union only). A method
 * that needs a capability is named `<capability kind>.<verb>` and names that kind in the registry.
 */

/** Host API versions this build of the contracts speaks, highest last. */
export const APP_BRIDGE_SUPPORTED_API_VERSIONS: readonly number[] = [APP_BRIDGE_API_VERSION];

const RequestIdSchema = z.string().min(1).max(64);

const envelopeBase = {
  apiVersion: AppBridgeApiVersionSchema,
  id: RequestIdSchema,
};

const NoParamsSchema = z.object({}).strict();

export const AppBridgeHandshakeParamsSchema = z.object({
  /** Every bridge API version the page can speak. */
  apiVersions: z.array(AppBridgeApiVersionSchema).min(1).max(16),
});

export const AppBridgeHandshakeResultSchema = z.object({
  /** The version both sides use from here on. */
  apiVersion: AppBridgeApiVersionSchema,
  /** The methods this app may call, given its grants. */
  methods: z.array(z.string().min(1)),
});

export const AppBridgeAppInfoResultSchema = z.object({
  appId: AppIdSchema,
  name: AppManifestSchema.shape.name,
  artifactId: ArtifactIdStringSchema,
  artifactVersion: ArtifactVersionNumberSchema,
  /**
   * What the user GRANTED this install, with scopes; not what the manifest requested. Folder
   * labels and connector ids are visible to the page on purpose: an app shows which it can use.
   */
  grantedCapabilities: AppGrantedCapabilitySetSchema,
});

export const AppBridgeRequestSchema = z.discriminatedUnion('method', [
  z.object({ ...envelopeBase, method: z.literal('bridge.handshake'), params: AppBridgeHandshakeParamsSchema }),
  z.object({ ...envelopeBase, method: z.literal('app.info'), params: NoParamsSchema }),
]);

export type AppBridgeRequest = z.infer<typeof AppBridgeRequestSchema>;
export type AppBridgeMethod = AppBridgeRequest['method'];
export type AppBridgeRequestOf<M extends AppBridgeMethod> = Extract<AppBridgeRequest, { method: M }>;

/**
 * Which grant each method needs; null means any installed app may call it. The host offers a
 * method only when this check passes, and rejects a call with `capability_not_granted` otherwise.
 */
export const APP_BRIDGE_METHODS = {
  'bridge.handshake': { capability: null },
  'app.info': { capability: null },
} as const satisfies Record<AppBridgeMethod, { capability: AppCapabilityKind | null }>;

const successBase = { ...envelopeBase, ok: z.literal(true) };

export const AppBridgeSuccessResponseSchema = z.discriminatedUnion('method', [
  z.object({ ...successBase, method: z.literal('bridge.handshake'), result: AppBridgeHandshakeResultSchema }),
  z.object({ ...successBase, method: z.literal('app.info'), result: AppBridgeAppInfoResultSchema }),
]);

export type AppBridgeSuccessResponse = z.infer<typeof AppBridgeSuccessResponseSchema>;
export type AppBridgeResultOf<M extends AppBridgeMethod> = Extract<AppBridgeSuccessResponse, { method: M }>['result'];

export const APP_BRIDGE_ERROR_CODES = [
  'invalid_request',
  'unknown_method',
  'unsupported_api_version',
  'capability_not_granted',
  /** The user turned down a prompt the call raised, or cancelled it. */
  'user_declined',
  'internal',
] as const;

export const AppBridgeErrorSchema = z.object({
  code: z.enum(APP_BRIDGE_ERROR_CODES),
  message: z.string().max(1000),
});

export type AppBridgeError = z.infer<typeof AppBridgeErrorSchema>;
export type AppBridgeErrorCode = AppBridgeError['code'];

/** A failed call. It carries no `method`, since an unknown or malformed method cannot be echoed. */
export const AppBridgeErrorResponseSchema = z.object({
  ...envelopeBase,
  ok: z.literal(false),
  error: AppBridgeErrorSchema,
});

export type AppBridgeErrorResponse = z.infer<typeof AppBridgeErrorResponseSchema>;

export const AppBridgeResponseSchema = z.union([AppBridgeSuccessResponseSchema, AppBridgeErrorResponseSchema]);
export type AppBridgeResponse = z.infer<typeof AppBridgeResponseSchema>;

/**
 * Reserved for methods that stream or report progress; no method uses it yet. Such a method
 * sends zero or more progress envelopes carrying the request `id`, with `seq` counting from 0,
 * then exactly one response. The method that introduces it defines the `data` schema.
 */
export const AppBridgeProgressSchema = z.object({
  ...envelopeBase,
  progress: z.object({ seq: z.int().nonnegative(), data: z.unknown() }),
});

export type AppBridgeProgress = z.infer<typeof AppBridgeProgressSchema>;

/** Host-to-page notifications; keyed by `event` the way requests are keyed by `method`. */
export const AppBridgeEventSchema = z.discriminatedUnion('event', [
  z.object({
    apiVersion: AppBridgeApiVersionSchema,
    event: z.literal('app.grantsChanged'),
    data: z.object({ grantedCapabilities: AppGrantedCapabilitySetSchema }),
  }),
]);

export type AppBridgeEvent = z.infer<typeof AppBridgeEventSchema>;

export function appBridgeSuccess<M extends AppBridgeMethod>(
  request: AppBridgeRequestOf<M>,
  result: AppBridgeResultOf<M>
): AppBridgeSuccessResponse {
  return AppBridgeSuccessResponseSchema.parse({
    apiVersion: request.apiVersion,
    id: request.id,
    ok: true,
    method: request.method,
    result,
  });
}

export function appBridgeFailure(
  request: { apiVersion: number; id: string },
  code: AppBridgeErrorCode,
  message: string
): AppBridgeErrorResponse {
  return { apiVersion: request.apiVersion, id: request.id, ok: false, error: { code, message } };
}

/**
 * The highest bridge API version both sides support, or null when they share none (the host
 * then answers the handshake with `unsupported_api_version`).
 */
export function negotiateAppBridgeApiVersion(
  hostVersions: readonly number[],
  pageVersions: readonly number[]
): number | null {
  const shared = pageVersions.filter(version => hostVersions.includes(version));
  return shared.length === 0 ? null : Math.max(...shared);
}

/** The methods an app with these granted capability kinds may call. */
export function appBridgeMethodsFor(grantedKinds: ReadonlySet<AppCapabilityKind>): AppBridgeMethod[] {
  return (Object.keys(APP_BRIDGE_METHODS) as AppBridgeMethod[]).filter(method => {
    const { capability } = APP_BRIDGE_METHODS[method];
    return capability === null || grantedKinds.has(capability);
  });
}
