import { z } from 'zod';

/**
 * A minimal Chrome DevTools Protocol client for the app_* tools: list a debugging port's pages and
 * send one page a few commands. Only ever pointed at 127.0.0.1 on a port app_launch chose; see
 * launchCommand.ts. Playwright would do the same in tens of megabytes the app does not otherwise need.
 */

const targetSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  url: z.string(),
  webSocketDebuggerUrl: z.string().optional(),
});

export type CdpTarget = z.infer<typeof targetSchema>;

const COMMAND_TIMEOUT_MS = 15_000;

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** The pages the app has open; devtools and service-worker targets are left out. */
export async function listPages(
  port: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal
): Promise<CdpTarget[]> {
  const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal });
  if (!response.ok) throw new Error(`The app's debugging port ${port} did not answer.`);
  const targets = z.array(targetSchema).parse(await response.json());
  return targets.filter(target => target.type === 'page' && !target.url.startsWith('devtools://'));
}

/** True once something answers on the port, false while nothing does. */
export async function portAnswers(port: number, fetchImpl: FetchLike = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** The WebSocket surface used here, so tests can stand one in. */
export interface SocketLike {
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export type SocketFactory = (url: string) => SocketLike;

const responseSchema = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

/** One connection to one page. Commands are answered by id; events are ignored. */
export class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private closed = false;

  private constructor(private readonly socket: SocketLike) {
    socket.addEventListener('message', event => this.onMessage(event.data));
    socket.addEventListener('close', () => this.failAll('The app closed the page.'));
    socket.addEventListener('error', () => this.failAll('The connection to the app failed.'));
  }

  static async open(target: CdpTarget, port: number, createSocket: SocketFactory = defaultSocket): Promise<CdpSession> {
    const url = target.webSocketDebuggerUrl;
    // Only the port app_launch chose: a page listing could otherwise name any socket.
    if (!url || !url.startsWith(`ws://127.0.0.1:${port}/`)) {
      throw new Error(`The page "${target.title}" cannot be driven: it has no local debugging connection.`);
    }
    const socket = createSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('Could not connect to the app.')));
    });
    return new CdpSession(socket);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('The connection to the app is closed.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The app did not answer ${method} within ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Runs a script in the page and returns its JSON value; a thrown error comes back as one. */
  async evaluate<T>(expression: string): Promise<T> {
    const result = z
      .object({
        result: z.object({ value: z.unknown().optional() }),
        exceptionDetails: z
          .object({ text: z.string(), exception: z.object({ description: z.string().optional() }).optional() })
          .optional(),
      })
      .parse(
        await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value as T;
  }

  close(): void {
    if (this.closed) return;
    this.failAll('The connection to the app is closed.');
    this.socket.close();
  }

  private onMessage(data: unknown): void {
    if (typeof data !== 'string') return;
    let parsed: z.infer<typeof responseSchema>;
    try {
      parsed = responseSchema.parse(JSON.parse(data));
    } catch {
      return; // An event, which carries no id.
    }
    const waiter = this.pending.get(parsed.id);
    if (!waiter) return;
    this.pending.delete(parsed.id);
    if (parsed.error) waiter.reject(new Error(parsed.error.message));
    else waiter.resolve(parsed.result);
  }

  private failAll(message: string): void {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(new Error(message));
    this.pending.clear();
  }
}

function defaultSocket(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike;
}
