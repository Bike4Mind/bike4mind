import { LOCAL_HOST_ID } from '@shared/hostBridge';
import {
  CLIENT_CAPABILITIES,
  CLIENT_REQUEST_MAX_PAYLOAD_BYTES,
  HOST_ERROR_CODES,
  HostRequestError,
  clientRequestMethods,
  isClientRequestMethod,
  payloadBytes,
  type ClientCapability,
  type ClientRequestMethod,
  type ClientRequestMethodOf,
  type ClientRequestParams,
  type ClientRequestResult,
} from '@shared/hostProtocol';

/** Which connection a client request came in on: the host, and the window (null for a host's control connection). */
export type ClientRequestOrigin = { hostId: string; windowId: number | null };

export type ClientRequestHandler<M extends ClientRequestMethod> = (
  params: ClientRequestParams<M>,
  origin: ClientRequestOrigin
) => Promise<ClientRequestResult<M>>;

/** Every method behind one capability: a capability is served whole or not at all. */
export type ClientCapabilityHandlers<C extends ClientCapability> = {
  [M in ClientRequestMethodOf<C>]: ClientRequestHandler<M>;
};

type AnyHandler = (params: unknown, origin: ClientRequestOrigin) => Promise<unknown>;

const refuse = (code: number, message: string): HostRequestError => new HostRequestError({ code, message });

/**
 * The client/* requests this app serves for its hosts. A capability is offered once its handlers
 * are registered, and only to the local host: remote host connections list none, and a client/*
 * request from any host but the local one is answered with capabilityUnavailable. A connection
 * lists the capabilities registered when it opened, so handlers are registered at startup.
 */
export class ClientRequestHandlers {
  private readonly handlers = new Map<ClientRequestMethod, AnyHandler>();
  private readonly registered = new Set<ClientCapability>();

  constructor(private readonly maxPayloadBytes: number = CLIENT_REQUEST_MAX_PAYLOAD_BYTES) {}

  register<C extends ClientCapability>(capability: C, handlers: ClientCapabilityHandlers<C>): void {
    if (this.registered.has(capability)) throw new Error(`Client capability ${capability} is already registered`);
    this.registered.add(capability);
    for (const [method, handler] of Object.entries(handlers) as Array<[ClientRequestMethod, AnyHandler]>) {
      this.handlers.set(method, handler);
    }
  }

  /** What a connection to `hostId` lists in host/initialize; null leaves the field out. */
  capabilitiesFor(hostId: string): ClientCapability[] | null {
    if (hostId !== LOCAL_HOST_ID) return null;
    return CLIENT_CAPABILITIES.filter(capability => this.registered.has(capability));
  }

  /** A transport's request handler: resolves with the result, or rejects with HostRequestError. */
  async handle(origin: ClientRequestOrigin, method: string, params: unknown): Promise<unknown> {
    if (!isClientRequestMethod(method)) throw refuse(HOST_ERROR_CODES.methodNotFound, `Method not found: ${method}`);
    if (origin.hostId !== LOCAL_HOST_ID) {
      throw refuse(HOST_ERROR_CODES.capabilityUnavailable, `This app serves ${method} for its local host only`);
    }
    const definition = clientRequestMethods[method];
    const handler = this.handlers.get(method);
    if (!handler) {
      throw refuse(HOST_ERROR_CODES.capabilityUnavailable, `This app does not offer ${definition.capability}`);
    }
    const parsed = definition.params.safeParse(params);
    if (!parsed.success) {
      throw new HostRequestError({
        code: HOST_ERROR_CODES.invalidParams,
        message: `Invalid params for ${method}`,
        data: parsed.error.issues,
      });
    }
    const result = definition.result.safeParse(await handler(parsed.data, origin));
    // The handler answered with something the protocol does not allow: this app's bug.
    if (!result.success) throw new Error(`Result of ${method} does not match the protocol`);
    if (payloadBytes(result.data) > this.maxPayloadBytes) {
      throw refuse(HOST_ERROR_CODES.payloadTooLarge, `The result of ${method} is over ${this.maxPayloadBytes} bytes`);
    }
    return result.data;
  }
}
