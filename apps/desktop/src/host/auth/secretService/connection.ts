import { createConnection, type Socket } from 'node:net';
import type { BusSocketAddress } from './busAddress';
import { decodeMessage, encodeMessage, frameLength, type DBusMessage } from './message';
import { DBusWireError, type DBusValue } from './wire';

export type DBusTransportFailure = 'connect-failed' | 'auth-rejected' | 'protocol' | 'closed' | 'timeout' | 'aborted';

/** The only error a {@link DBusClient} throws. Its message never carries message contents. */
export class DBusTransportError extends Error {
  override readonly name = 'DBusTransportError';
  constructor(
    readonly kind: DBusTransportFailure,
    message: string
  ) {
    super(message);
  }
}

export type MethodCall = {
  destination: string;
  path: string;
  interface: string;
  member: string;
  signature?: string;
  body?: readonly DBusValue[];
};

/** An error reply is data, not a throw: the caller decides what each error name means. */
export type MethodReply =
  { ok: true; signature: string; body: readonly DBusValue[] } | { ok: false; errorName: string };

/** The small surface the key store needs; a different transport only has to provide this. */
export type DBusClient = {
  call(call: MethodCall, signal: AbortSignal): Promise<MethodReply>;
  close(): void;
};

/** Long enough for any line the bus sends during authentication. */
const MAX_AUTH_LINE_BYTES = 512;
const AUTH_OK = /^OK [0-9a-f]{32}$/;
/**
 * Asks the bus not to start a service for the call. The host only uses a Secret Service that is
 * already running, so it never launches a keyring daemon (or its unlock dialog) on its own.
 */
const NO_AUTO_START = 0x2;

/**
 * Connects to the bus, authenticates with SASL EXTERNAL as `uid`, and sends Hello. Rejects with a
 * {@link DBusTransportError}; the socket is closed on every failure path and by `close()`.
 */
export async function openBusConnection(
  address: BusSocketAddress,
  uid: number,
  signal: AbortSignal
): Promise<DBusClient> {
  const connection = new BusConnection(address, uid);
  try {
    await connection.open(signal);
    return connection;
  } catch (err) {
    connection.close();
    throw err;
  }
}

class BusConnection implements DBusClient {
  private readonly socket: Socket;
  private state: 'connecting' | 'authenticating' | 'ready' | 'closed' = 'connecting';
  private authBuffer: Buffer = Buffer.alloc(0);
  private frameBuffer: Buffer = Buffer.alloc(0);
  private serial = 0;
  private readonly pending = new Map<
    number,
    { resolve(reply: MethodReply): void; reject(err: DBusTransportError): void }
  >();
  private onOpenSettled: ((err?: DBusTransportError) => void) | null = null;

  constructor(address: BusSocketAddress, uid: number) {
    this.socket = createConnection({ path: address.kind === 'path' ? address.path : `\0${address.name}` });
    this.socket.on('connect', () => {
      this.state = 'authenticating';
      const identity = Buffer.from(String(uid), 'ascii').toString('hex');
      this.socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${identity}\r\n`, 'ascii')]));
    });
    this.socket.on('data', chunk => this.receive(chunk));
    this.socket.on('error', () =>
      this.fail(
        this.state === 'connecting'
          ? new DBusTransportError('connect-failed', 'could not connect to the session bus')
          : new DBusTransportError('closed', 'the session bus connection failed')
      )
    );
    this.socket.on('close', () => this.fail(new DBusTransportError('closed', 'the session bus closed the connection')));
  }

  async open(signal: AbortSignal): Promise<void> {
    await this.withSignal(
      signal,
      new Promise<void>((resolve, reject) => {
        this.onOpenSettled = err => (err ? reject(err) : resolve());
      })
    );
    const hello = await this.call(
      {
        destination: 'org.freedesktop.DBus',
        path: '/org/freedesktop/DBus',
        interface: 'org.freedesktop.DBus',
        member: 'Hello',
      },
      signal
    );
    if (!hello.ok || hello.signature !== 's') throw new DBusTransportError('protocol', 'the bus refused Hello');
  }

  call(call: MethodCall, signal: AbortSignal): Promise<MethodReply> {
    if (this.state !== 'ready')
      return Promise.reject(new DBusTransportError('closed', 'the session bus connection is not open'));
    this.serial = this.serial >= 0xffffffff ? 1 : this.serial + 1;
    const serial = this.serial;
    let frame: Buffer;
    try {
      frame = encodeMessage({
        type: 'method_call',
        serial,
        flags: NO_AUTO_START,
        ...call,
        signature: call.signature ?? '',
        body: call.body ?? [],
      });
    } catch (err) {
      return Promise.reject(new DBusTransportError('protocol', describeWireError(err, 'could not encode the call')));
    }
    const reply = new Promise<MethodReply>((resolve, reject) => this.pending.set(serial, { resolve, reject }));
    this.socket.write(frame);
    return this.withSignal(signal, reply).finally(() => this.pending.delete(serial));
  }

  close(): void {
    this.fail(new DBusTransportError('closed', 'the session bus connection was closed'));
  }

  private receive(chunk: Buffer): void {
    if (this.state === 'authenticating') {
      this.receiveAuth(chunk);
      return;
    }
    if (this.state !== 'ready') return;
    this.frameBuffer = this.frameBuffer.length === 0 ? chunk : Buffer.concat([this.frameBuffer, chunk]);
    try {
      for (;;) {
        const length = frameLength(this.frameBuffer);
        if (length === null || this.frameBuffer.length < length) return;
        const frame = this.frameBuffer.subarray(0, length);
        this.frameBuffer = this.frameBuffer.subarray(length);
        this.dispatch(decodeMessage(frame));
      }
    } catch (err) {
      this.fail(new DBusTransportError('protocol', describeWireError(err, 'the session bus sent a malformed message')));
    }
  }

  private receiveAuth(chunk: Buffer): void {
    this.authBuffer = Buffer.concat([this.authBuffer, chunk]);
    const end = this.authBuffer.indexOf('\r\n');
    if (end < 0) {
      if (this.authBuffer.length > MAX_AUTH_LINE_BYTES) {
        this.fail(new DBusTransportError('protocol', 'the session bus sent an over-long authentication line'));
      }
      return;
    }
    const line = this.authBuffer.subarray(0, end).toString('latin1');
    const rest = this.authBuffer.subarray(end + 2);
    this.authBuffer = Buffer.alloc(0);
    if (line.startsWith('REJECTED')) {
      this.fail(new DBusTransportError('auth-rejected', 'the session bus rejected authentication'));
      return;
    }
    if (!AUTH_OK.test(line)) {
      this.fail(new DBusTransportError('protocol', 'the session bus sent an unexpected authentication reply'));
      return;
    }
    this.socket.write('BEGIN\r\n');
    this.state = 'ready';
    this.settleOpen();
    if (rest.length > 0) this.receive(rest);
  }

  private dispatch(message: DBusMessage): void {
    if (message.type !== 'method_return' && message.type !== 'error') return;
    const waiter = message.replySerial === undefined ? undefined : this.pending.get(message.replySerial);
    if (!waiter) return;
    waiter.resolve(
      message.type === 'error'
        ? { ok: false, errorName: message.errorName ?? '' }
        : { ok: true, signature: message.signature, body: message.body }
    );
  }

  private fail(err: DBusTransportError): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.socket.destroy();
    this.settleOpen(err);
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
  }

  private settleOpen(err?: DBusTransportError): void {
    const settle = this.onOpenSettled;
    this.onOpenSettled = null;
    settle?.(err);
  }

  /** Rejects as soon as `signal` aborts, distinguishing a timeout from a cancel. */
  private withSignal<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
    if (signal.aborted) {
      void work.catch(() => undefined);
      return Promise.reject(abortError(signal));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }
}

function abortError(signal: AbortSignal): DBusTransportError {
  const reason: unknown = signal.reason;
  const timedOut = reason instanceof Error && reason.name === 'TimeoutError';
  return timedOut
    ? new DBusTransportError('timeout', 'the session bus did not answer in time')
    : new DBusTransportError('aborted', 'the session bus call was cancelled');
}

function describeWireError(err: unknown, fallback: string): string {
  return err instanceof DBusWireError ? `${fallback}: ${err.message}` : fallback;
}
