import { z, type ZodType } from 'zod';

/*
 * Requests a host sends to a client (since 1.6, host capability `clientRequests`), for the few
 * tools that need something only the client app has. A client lists what it can serve in
 * `host/initialize` (`clientCapabilities`); a host sends a client only the methods of a capability
 * it listed, so a client before 1.6, which lists none, never gets one. Requests travel in the same
 * JSON-RPC envelope as the client's own; ids the host issues carry HOST_ISSUED_ID_PREFIX, and a
 * client's are numbers, so the two never collide.
 */

/** What a client can do for a host. On the wire these are plain strings, as host capabilities are. */
export const CLIENT_CAPABILITIES = ['browserPane', 'screenCapture', 'modelCapture'] as const;
export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number];

export const MAX_CLIENT_CAPABILITIES = 32;
export const clientCapabilitiesSchema = z.array(z.string().min(1).max(64)).max(MAX_CLIENT_CAPABILITIES);

export const isClientCapability = (name: string): name is ClientCapability =>
  (CLIENT_CAPABILITIES as readonly string[]).includes(name);

/** The lowest agreed minor at which a host sends client requests and serves `client/focus`. */
export const CLIENT_REQUESTS_SINCE_MINOR = 6;

/** The most windows and screens one `client/screen.list` answer carries; a client sends the first of any more. */
export const MAX_SCREEN_SOURCES = 500;
/** The longest title a listed source carries, in UTF-16 units; a client cuts a longer one. */
export const MAX_SCREEN_SOURCE_NAME_LENGTH = 256;

/** The largest params or result either side sends or accepts, measured as UTF-8 JSON, in bytes. */
export const CLIENT_REQUEST_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/** How long a host waits for a client's answer before the request fails as a tool error, in ms. */
export const CLIENT_REQUEST_TIMEOUT_MS = 60_000;

const sessionId = z.string().min(1).max(64);
const captureResult = z.strictObject({ mediaType: z.string().min(1).max(128), base64: z.string() });

/** Whether the client may capture other apps' windows, as the OS reports it; the wording is the host's. */
export const screenAccessSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('granted') }),
  z.strictObject({ state: z.literal('not-determined') }),
  z.strictObject({ state: z.literal('denied') }),
  z.strictObject({ state: z.literal('unsupported') }),
]);
export type ScreenAccessState = z.infer<typeof screenAccessSchema>;

export const screenSourceSchema = z.strictObject({
  // A capturer's own id, `window:<n>:<n>` or `screen:<n>:<n>`; client/screen.capture takes it as `display`.
  id: z.string().min(1).max(64),
  kind: z.enum(['window', 'screen']),
  name: z.string().max(MAX_SCREEN_SOURCE_NAME_LENGTH),
});

/** Every method a host may send a client, with the capability the client must have listed for it. */
export const clientRequestMethods = {
  // One browser-pane action for the session's tab; `action` and `args` are the browser tool's own.
  'client/browser.invoke': {
    capability: 'browserPane',
    params: z.strictObject({
      sessionId,
      action: z.string().min(1).max(64),
      args: z.record(z.string(), z.unknown()),
    }),
    result: z.strictObject({ result: z.unknown() }),
  },
  'client/browser.closeSession': {
    capability: 'browserPane',
    params: z.strictObject({ sessionId }),
    result: z.strictObject({}),
  },
  // `display` is a source id from client/screen.list (a window or a screen); without it, the
  // display the client's focused window is on.
  'client/screen.capture': {
    capability: 'screenCapture',
    params: z.strictObject({ display: z.string().min(1).max(64).optional() }),
    result: captureResult,
  },
  // Part of `screenCapture` with client/screen.capture: a client that lists the capability serves
  // both. The access state and, only while access is granted, the windows and screens open now. It
  // never raises the OS permission prompt: a capture request while access is not-determined does.
  // Added to 1.6 without a minor bump: it is served only by a client that offers `screenCapture`.
  'client/screen.list': {
    capability: 'screenCapture',
    params: z.strictObject({}),
    result: z.strictObject({
      access: screenAccessSchema,
      sources: z.array(screenSourceSchema).max(MAX_SCREEN_SOURCES),
    }),
  },
  // `request` is the 3D view's own capture request (camera, size), passed through unchanged.
  'client/model.capture': {
    capability: 'modelCapture',
    params: z.strictObject({ sessionId, request: z.record(z.string(), z.unknown()) }),
    result: captureResult,
  },
} as const satisfies Record<string, { capability: ClientCapability; params: ZodType; result: ZodType }>;

export type ClientRequestMethod = keyof typeof clientRequestMethods;
export type ClientRequestParams<M extends ClientRequestMethod> = z.infer<(typeof clientRequestMethods)[M]['params']>;
export type ClientRequestResult<M extends ClientRequestMethod> = z.infer<(typeof clientRequestMethods)[M]['result']>;

export const isClientRequestMethod = (name: string): name is ClientRequestMethod =>
  Object.hasOwn(clientRequestMethods, name);

/** The methods behind one capability, which a client that lists it must serve. */
export type ClientRequestMethodOf<C extends ClientCapability> = {
  [M in ClientRequestMethod]: (typeof clientRequestMethods)[M]['capability'] extends C ? M : never;
}[ClientRequestMethod];

/** The one client-to-host method of this surface, gated in hostMethodRequirements. */
export const clientFocusMethods = {
  // The user focused this client, so the host sends its next client request here rather than to
  // another client that lists the same capability.
  'client/focus': { params: z.strictObject({}).optional(), result: z.strictObject({}) },
} as const;

const utf8 = new TextEncoder();

/** The size `value` has on the wire as UTF-8 JSON, in bytes; 0 for a value JSON leaves out. */
export function payloadBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : utf8.encode(json).byteLength;
}
