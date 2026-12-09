import http from 'node:http';
import https from 'node:https';

/**
 * The approval judge's connection to the B4M completion endpoint. Judge calls come minutes apart,
 * so each one used to open a cold connection (connect plus TLS is about a second of the judge's
 * budget). One shared keep-alive agent holds a warm socket between them, `warm` opens it just
 * before a judge call can be needed, and `requestOptions` measures what each call spent on connect
 * and on waiting for the server so a slow judge can be told apart as network or server.
 *
 * Only the judge's request uses this agent; the app's other traffic is untouched, and nothing here
 * changes what is sent, who is billed or how a failure is decided.
 */

/** What one judge request spent: both in ms, measured from the moment the request was issued. */
export type JudgeTiming = {
  /** Time to a usable connection (TCP plus TLS); 0 when a warm socket was reused. */
  connectMs?: number;
  /** Time to the response headers, connect included. Absent when none arrived. */
  ttfbMs?: number;
};

/** A free socket is dropped after this much idle time, under the load balancers' usual 60 s. */
const SOCKET_IDLE_MS = 30_000;
/** A warm-up that has not finished by now is abandoned. */
const WARM_TIMEOUT_MS = 3_000;
/** Warming again inside this window would only repeat a socket that is still free. */
const WARM_INTERVAL_MS = 15_000;

type Options = {
  now?: () => number;
};

export class JudgeConnection {
  private readonly now: () => number;
  /** One free socket is all a serial judge needs; a second covers a shadow call beside a live one. */
  private readonly agentOptions = {
    keepAlive: true,
    maxSockets: 4,
    maxFreeSockets: 2,
    timeout: SOCKET_IDLE_MS,
  } as const;
  private readonly httpsAgent = new https.Agent(this.agentOptions);
  private readonly httpAgent = new http.Agent(this.agentOptions);
  private lastWarm = Number.NEGATIVE_INFINITY;
  private warming = false;

  constructor(options: Options = {}) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Opens (or refreshes) the shared connection to `url` with a bare GET that carries no credentials,
   * body or session (the server refuses it; only the connection matters). Never rejects and never throws: a failed or slow warm-up leaves
   * the judge to open its own connection, exactly as before. Throttled, so a burst of tool calls
   * makes one request.
   */
  warm(url: string): void {
    const at = this.now();
    if (this.warming || at - this.lastWarm < WARM_INTERVAL_MS) return;
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return;
    }
    const secure = target.protocol === 'https:';
    if (!secure && target.protocol !== 'http:') return;
    this.warming = true;
    this.lastWarm = at;
    const done = (): void => {
      this.warming = false;
    };
    try {
      const request = (secure ? https : http).request(
        target,
        { method: 'GET', agent: secure ? this.httpsAgent : this.httpAgent, timeout: WARM_TIMEOUT_MS },
        response => {
          response.resume();
          response.once('close', done);
        }
      );
      request.once('timeout', () => request.destroy());
      request.once('error', done);
      request.once('close', done);
      request.end();
    } catch {
      done();
    }
  }

  /**
   * The axios request options that route one request over the shared agent and report its timing
   * as it becomes known: `connectMs` once the socket is usable, `ttfbMs` with the response headers.
   */
  requestOptions(report: (timing: JudgeTiming) => void): JudgeRequestOptions {
    return {
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent,
      transport: {
        request: (options, callback) => {
          const started = this.now();
          const secure = options.protocol !== 'http:';
          // axios hands a custom transport its agents only as `agents`; without this it would use the global one.
          const agent = options.agent ?? (secure ? this.httpsAgent : this.httpAgent);
          const request = (secure ? https : http).request({ ...options, agent }, response => {
            report({ ttfbMs: this.now() - started });
            callback?.(response);
          });
          request.once('socket', socket => {
            if (request.reusedSocket) {
              report({ connectMs: 0 });
              return;
            }
            socket.once(secure ? 'secureConnect' : 'connect', () => report({ connectMs: this.now() - started }));
          });
          return request;
        },
      },
    };
  }

  /** Closes every pooled socket; for shutdown and tests. */
  destroy(): void {
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
  }
}

/** The subset of an axios request config the shared connection sets. */
export type JudgeRequestOptions = {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
  transport: {
    request: (options: http.RequestOptions, callback?: (response: http.IncomingMessage) => void) => http.ClientRequest;
  };
};
