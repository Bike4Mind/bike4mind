import {
  CLIENT_REQUEST_MAX_PAYLOAD_BYTES,
  CLIENT_REQUEST_TIMEOUT_MS,
  HOST_ERROR_CODES,
  HOST_ISSUED_ID_PREFIX,
  clientRequestMethods,
  hostRequest,
  isClientCapability,
  isHostIssuedId,
  PendingRequestTable,
  payloadBytes,
  type ClientCapability,
  type ClientRequestMethod,
  type ClientRequestParams,
  type ClientRequestResult,
  type HostRequest,
  type HostResponse,
} from '@shared/hostProtocol';

/**
 * Why a client request failed. Each surfaces as the tool's error, never as a failed turn:
 * - `unavailable`: no connected client offers the capability.
 * - `timedOut`: the client did not answer in time.
 * - `disconnected`: the client went away before it answered.
 * - `tooLarge`: the params or the result is over CLIENT_REQUEST_MAX_PAYLOAD_BYTES.
 * - `refused`: the client answered with an error.
 * - `invalidResult`: the client answered in a shape the method does not allow.
 */
export type ClientRequestFailureKind =
  'unavailable' | 'timedOut' | 'disconnected' | 'tooLarge' | 'refused' | 'invalidResult';

export class ClientRequestError extends Error {
  constructor(
    readonly kind: ClientRequestFailureKind,
    message: string,
    /** The client's JSON-RPC error code, for `refused`. */
    readonly code?: number
  ) {
    super(message);
    this.name = 'ClientRequestError';
  }
}

/** The client capabilities a turn wanted, split into those a connected client offers and the rest. */
export type ClientToolAvailability = {
  offered: ClientCapability[];
  /** Every wanted capability no connected client offers, served on this host before or not: wider than `notice`. */
  missing: ClientCapability[];
  /**
   * What the turn tells the model and the user about the missing ones that a client served on
   * this host before; null when there are none, so a host no client ever served stays quiet.
   */
  notice: string | null;
};

const CAPABILITY_LABELS: Record<ClientCapability, string> = {
  browserPane: 'the browser pane',
  screenCapture: 'screen capture',
  modelCapture: '3D model capture',
};

type Peer = {
  readonly send: (request: HostRequest) => void;
  capabilities: ReadonlySet<ClientCapability>;
  /** Values of the router's clock; `focusedAt` is 0 until the client reports a focus. */
  readonly connectedAt: number;
  focusedAt: number;
  readonly pending: PendingRequestTable<ClientRequestMethod>;
};

/** One connection's side of the router, held by the connection that owns it. */
export type ClientPeer = {
  /**
   * Records what the client serves, replacing what it listed before; names this host does not know are dropped.
   * The host's record that a capability was served at all is not replaced: it stands for the router's life.
   */
  declare(capabilities: readonly string[]): void;
  /** The user focused this client. */
  focus(): void;
  /** A response to a request this router sent; false when it answers none of them. */
  receive(response: HostResponse): boolean;
  /** The client is gone: every request waiting on it fails now, as `disconnected`. */
  detach(): void;
};

export type ClientRequestRouterOptions = {
  timeoutMs?: number;
  maxPayloadBytes?: number;
};

const describe = (method: ClientRequestMethod) => `the app's ${method} request`;

/**
 * Sends client/* requests to the clients connected to this host. Each request goes to the client
 * that offers its capability and that the user focused last; a client that never reported a
 * focus ranks below every one that did, and among those the latest to connect wins. Requests are
 * bounded both ways by size and by time, and a client that disconnects fails what it still owed
 * at once.
 */
export class ClientRequestRouter {
  private readonly peers = new Set<Peer>();
  /** Every capability some client has declared on this host, connected or not. */
  private readonly served = new Set<ClientCapability>();
  private readonly timeoutMs: number;
  private readonly maxPayloadBytes: number;
  private clock = 0;
  private nextId = 1;

  constructor(options: ClientRequestRouterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CLIENT_REQUEST_TIMEOUT_MS;
    this.maxPayloadBytes = options.maxPayloadBytes ?? CLIENT_REQUEST_MAX_PAYLOAD_BYTES;
  }

  attach(send: (request: HostRequest) => void): ClientPeer {
    const peer: Peer = {
      send,
      capabilities: new Set(),
      connectedAt: ++this.clock,
      focusedAt: 0,
      // Ids come from the router's one counter, so they are unique across clients too.
      pending: new PendingRequestTable(() => `${HOST_ISSUED_ID_PREFIX}${this.nextId++}`),
    };
    this.peers.add(peer);
    return {
      declare: capabilities => {
        peer.capabilities = new Set(capabilities.filter(isClientCapability));
        for (const capability of peer.capabilities) this.served.add(capability);
      },
      focus: () => {
        peer.focusedAt = ++this.clock;
      },
      receive: response => this.receive(peer, response),
      detach: () => this.detach(peer),
    };
  }

  offers(capability: ClientCapability): boolean {
    return this.pick(capability) !== undefined;
  }

  /**
   * Which of `wanted` a turn may offer the model right now, and the notice for the missing ones
   * that were lost: a capability no client has served on this host is left out without one.
   */
  availability(wanted: readonly ClientCapability[]): ClientToolAvailability {
    const offered = wanted.filter(capability => this.offers(capability));
    const missing = wanted.filter(capability => !offered.includes(capability));
    const lost = missing.filter(capability => this.served.has(capability));
    const notice =
      lost.length === 0
        ? null
        : `Tools that use ${lost.map(capability => CAPABILITY_LABELS[capability]).join(', ')} are off for this ` +
          'turn: no connected Bike4Mind app window offers them.';
    return { offered, missing, notice };
  }

  /**
   * Rejects with ClientRequestError (see ClientRequestFailureKind), or with a ZodError when the
   * params break the protocol, which is the caller's bug.
   */
  async request<M extends ClientRequestMethod>(
    method: M,
    params: ClientRequestParams<M>
  ): Promise<ClientRequestResult<M>> {
    const definition = clientRequestMethods[method];
    // A host bug, not the client's: the caller built params the protocol does not allow.
    const checked = definition.params.parse(params);
    if (payloadBytes(checked) > this.maxPayloadBytes) {
      throw new ClientRequestError('tooLarge', `The params of ${describe(method)} are too large`);
    }
    const peer = this.pick(definition.capability);
    if (!peer) {
      throw new ClientRequestError(
        'unavailable',
        `No connected app offers ${CAPABILITY_LABELS[definition.capability]}`
      );
    }
    const write = (id: string | number) => {
      try {
        peer.send(hostRequest(id, method, checked));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ClientRequestError('disconnected', `${describe(method)} could not be sent: ${reason}`);
      }
    };
    const result = peer.pending.send(method, write, {
      timeoutMs: this.timeoutMs,
      onTimeout: () =>
        new ClientRequestError('timedOut', `${describe(method)} was not answered within ${this.timeoutMs / 1000} s`),
    });
    // receive() resolves only with a result parsed by this method's own result schema.
    return result as Promise<ClientRequestResult<M>>;
  }

  private pick(capability: ClientCapability): Peer | undefined {
    let best: Peer | undefined;
    for (const peer of this.peers) {
      if (!peer.capabilities.has(capability)) continue;
      if (!best || outranks(peer, best)) best = peer;
    }
    return best;
  }

  private receive(peer: Peer, response: HostResponse): boolean {
    if (!isHostIssuedId(response.id)) return false;
    const entry = peer.pending.take(response.id);
    if (!entry) return false;
    const { method } = entry;
    if ('error' in response) {
      const kind = response.error.code === HOST_ERROR_CODES.payloadTooLarge ? 'tooLarge' : 'refused';
      entry.reject(new ClientRequestError(kind, response.error.message, response.error.code));
      return true;
    }
    if (payloadBytes(response.result) > this.maxPayloadBytes) {
      entry.reject(new ClientRequestError('tooLarge', `The answer to ${describe(method)} is too large`));
      return true;
    }
    const result = clientRequestMethods[method].result.safeParse(response.result);
    if (!result.success) {
      entry.reject(new ClientRequestError('invalidResult', `The answer to ${describe(method)} is malformed`));
      return true;
    }
    entry.resolve(result.data);
    return true;
  }

  private detach(peer: Peer): void {
    if (!this.peers.delete(peer)) return;
    peer.pending.rejectAll(
      method => new ClientRequestError('disconnected', `The app closed before it answered ${describe(method)}`)
    );
  }
}

// Both values come from one clock, so a client that reported a focus beats every one that did not.
const outranks = (a: Peer, b: Peer): boolean =>
  a.focusedAt !== b.focusedAt ? a.focusedAt > b.focusedAt : a.connectedAt > b.connectedAt;
