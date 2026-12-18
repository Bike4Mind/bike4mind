import {
  answerHostRequest,
  HOST_ERROR_CODES,
  HostConnectError,
  HostRequestError,
  hostRequest,
  isHostNotification,
  isHostRequest,
  isHostResponse,
  parseHostMessage,
  type HostMessage,
  type HostRequest,
  type HostCloseReason,
  type HostNotification,
  type HostRequestHandler,
  type HostTransport,
} from '@shared/hostProtocol';
import type { HostServer } from './HostServer';

// The JSON round trip is the wire's: a value that would not survive the SSH transport fails
// here too, so a host cannot behave differently for the local client than for a remote one.
function overTheWire(message: unknown): HostMessage {
  const parsed = parseHostMessage(JSON.parse(JSON.stringify(message)));
  if (!parsed.ok) throw new HostRequestError(parsed.error);
  return parsed.message;
}

const closedError = (method: string) =>
  new HostConnectError({
    kind: 'lost',
    detail: `Host connection is closed; ${method} was not answered`,
    stderrTail: '',
  });

/**
 * A transport to a HostServer in the same process. Every message is serialised and parsed as
 * a wire message would be, both ways, the host's own requests and the answers to them included.
 */
export function createInProcessTransport(server: Pick<HostServer, 'connect'>, reportError: (error: unknown) => void) {
  const listeners = new Set<(notification: HostNotification) => void>();
  const closeListeners = new Set<(reason: HostCloseReason) => void>();
  let requestHandler: HostRequestHandler | null = null;
  let nextId = 1;
  let closed = false;

  const answer = async (request: HostRequest) => {
    const response = overTheWire(await answerHostRequest(requestHandler, request));
    if (closed || !isHostResponse(response)) return;
    connection.receive(response);
  };

  const connection = server.connect(outgoing => {
    try {
      const message = overTheWire(outgoing);
      if (isHostRequest(message)) {
        void answer(message).catch(reportError);
        return;
      }
      if (!isHostNotification(message)) throw new Error('The host sent a response no request waits for');
      for (const listener of listeners) listener(message);
    } catch (error) {
      reportError(error);
    }
  });

  const transport: HostTransport = {
    async request(method, params) {
      if (closed) throw closedError(method);
      const request = overTheWire(hostRequest(nextId++, method, params));
      if (!isHostRequest(request)) {
        throw new HostRequestError({ code: HOST_ERROR_CODES.invalidRequest, message: 'Not a request' });
      }
      const handled = await connection.handle(request);
      if (closed) throw closedError(method);
      const response = overTheWire(handled);
      if (!isHostResponse(response) || response.id !== request.id) {
        throw new HostRequestError({ code: HOST_ERROR_CODES.internalError, message: `No response to ${method}` });
      }
      if ('error' in response) throw new HostRequestError(response.error);
      return response.result;
    },
    onNotification(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onRequest(handler) {
      requestHandler = handler;
      return () => {
        if (requestHandler === handler) requestHandler = null;
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      requestHandler = null;
      connection.close();
      const notify = [...closeListeners];
      closeListeners.clear();
      for (const listener of notify) listener({ initiator: 'client' });
    },
  };
  return transport;
}
