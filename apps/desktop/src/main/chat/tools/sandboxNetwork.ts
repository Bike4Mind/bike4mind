import { randomUUID } from 'node:crypto';
import type { SandboxDenial } from './sandboxDenials';
import {
  startSandboxProxy,
  type AllowedHost,
  type SandboxCallIdentity,
  type SandboxNetworkLogEntry,
  type SandboxProxy,
  type SandboxProxyOptions,
} from './sandboxProxy';
import { isHarmlessDenial, looksLikeSandboxFailure } from './sandboxRouting';

/**
 * Launch wiring for network inside the shell sandbox (docs/sandbox-network-design.md 4.1, 4.2 and 4.8): one
 * loopback proxy for the app, a per-call credential, the environment a proxied command gets, and the rule that
 * sends a failed proxied run back outside the sandbox, where it would have run before this route existed.
 */

/** Set in a proxied command's environment, so the command (and a failure note) can tell network goes through the proxy. */
export const SANDBOX_NETWORK_ENV = 'B4M_DESKTOP_SANDBOX_NETWORK';

const NO_PROXY_HOSTS = 'localhost,127.0.0.1,::1';
const PROXY_VARIABLES = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'] as const;
/** After a failed start, launches route outside without retrying for this long (ms). */
const START_RETRY_MS = 60_000;

/** What `sandboxCommand` adds to a proxied launch: variables, and git config entries appended to the user's own. */
export type SandboxNetworkLaunch = {
  env: Readonly<Record<string, string>>;
  gitConfig: readonly (readonly [key: string, value: string])[];
};

export function proxyLaunch(proxyUrl: string): SandboxNetworkLaunch {
  const env: Record<string, string> = {};
  for (const name of PROXY_VARIABLES) {
    env[name] = proxyUrl;
    env[name.toLowerCase()] = proxyUrl;
  }
  env.NO_PROXY = NO_PROXY_HOSTS;
  env.no_proxy = NO_PROXY_HOSTS;
  // npm-family tools that read only their own config, not the variables above.
  env.npm_config_proxy = proxyUrl;
  env.npm_config_https_proxy = proxyUrl;
  env[SANDBOX_NETWORK_ENV] = '1';
  // Command scope, so a `http.proxy` in the user's own git config cannot send git around the proxy.
  return { env, gitConfig: [['http.proxy', proxyUrl]] };
}

/** One host a proxied call reached or was refused; `allowed` when any of its connections to it was. */
export type NetworkHost = { host: string; allowed: boolean };

/** Why a proxied run was not the result: no proxy or launch, or the run failed in a way routing outside may avoid. */
export type ProxyFallbackReason =
  'proxy-unavailable' | 'launch-failed' | 'refused' | 'sandbox-denied' | 'no-proxy-traffic' | 'network-error';

/** What the approval log records for a call routed through the proxy, once it ends. */
export type SandboxNetworkReport = { networkHosts: NetworkHost[]; fallback?: ProxyFallbackReason };

/**
 * How long an approval log line waits for its proxied call to end (ms). Past it the line is written without
 * `networkHosts`, so a long command, or the app quitting during one, cannot hold back or lose the decision.
 */
export const NETWORK_REPORT_WAIT_MS = 120_000;

/** The report, or undefined once `waitMs` passes first. */
export async function withinNetworkReportWait(
  report: Promise<SandboxNetworkReport | undefined>,
  waitMs: number = NETWORK_REPORT_WAIT_MS
): Promise<SandboxNetworkReport | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  try {
    return await Promise.race([report, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function networkHosts(entries: readonly Pick<SandboxNetworkLogEntry, 'host' | 'decision'>[]): NetworkHost[] {
  const hosts = new Map<string, boolean>();
  for (const { host, decision } of entries) hosts.set(host, (hosts.get(host) ?? false) || decision === 'allowed');
  return [...hosts].map(([host, allowed]) => ({ host, allowed }));
}

/** Output of a client that could not reach or talk through the proxy: refused, unauthenticated, unresolved, cut, or TLS. */
const NETWORK_FAILURE_SIGNS =
  /\b407\b|proxy|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|getaddrinfo|could not resolve|nodename nor servname|connection refused|connection reset|network is unreachable|failed to connect|unable to access|timed out|SSL|\bTLS\b|certificate|handshake/i;

export type ProxiedRunEvidence = {
  outcome: { exitCode: number | null; timedOut: boolean; watchStopped: boolean; stdout: string; stderr: string };
  connections: readonly Pick<SandboxNetworkLogEntry, 'host' | 'decision'>[];
  /** What the sandbox denied during the run; null when unknown. */
  denials: readonly SandboxDenial[] | null;
};

/**
 * Whether a finished proxied run must be run again outside the sandbox, and why. Only a failure that plainly had
 * nothing to do with the route is kept: every connection went through the proxy and was allowed, the sandbox denied
 * nothing that matters, and the output shows no network trouble. Anything less clear goes back outside, so the
 * proxy can never turn a call that ran before into one that fails.
 */
export function proxiedRunFallback({ outcome, connections, denials }: ProxiedRunEvidence): ProxyFallbackReason | null {
  if (outcome.watchStopped || (outcome.exitCode === 0 && !outcome.timedOut)) return null;
  if (connections.some(entry => entry.decision !== 'allowed')) return 'refused';
  const blocking =
    denials === null ? looksLikeSandboxFailure(outcome) : denials.some(denial => !isHarmlessDenial(denial));
  if (blocking) return 'sandbox-denied';
  if (connections.length === 0) return 'no-proxy-traffic';
  if (NETWORK_FAILURE_SIGNS.test(outcome.stderr) || NETWORK_FAILURE_SIGNS.test(outcome.stdout)) return 'network-error';
  return null;
}

/** One call registered with the proxy. */
export type ProxiedCall = {
  launch: SandboxNetworkLaunch;
  /** Ends the credential and returns every connection the call made; cut connections are included. */
  finish: () => SandboxNetworkLogEntry[];
  /** The connections recorded so far, leaving the credential live. */
  seen: () => SandboxNetworkLogEntry[];
  /** Ends the credential; idempotent. The cleanup of a run that moved to the background calls it when the run ends. */
  release: () => void;
};

/** What a shell tool needs from the app to route a call through the proxy. */
export type SandboxNetworkAccess = {
  /** The `sandboxNetwork` preference; false when it cannot be read. */
  enabled: () => Promise<boolean>;
  /** A registered call, or null when the proxy or the allowlist is unavailable. Never throws. */
  open: (identity: { sessionId?: string; callId?: string; project?: string }) => Promise<ProxiedCall | null>;
};

type AllowlistSource = {
  enabled: () => Promise<boolean>;
  effectiveAllowlist: (project?: string) => Promise<AllowedHost[]>;
};

type CallRecord = { allowlist: readonly AllowedHost[]; entries: SandboxNetworkLogEntry[] };

/** The app's one proxy, started on first use; each call gets its own credential and an allowlist snapshot. */
export class SandboxNetworkGateway implements SandboxNetworkAccess {
  private proxy: Promise<SandboxProxy> | null = null;
  private failedAt: number | null = null;
  private readonly calls = new Map<string, CallRecord>();

  constructor(
    private readonly source: AllowlistSource,
    private readonly dataDirectory: string,
    private readonly warn: (message: string) => void,
    private readonly start: (options: SandboxProxyOptions) => Promise<SandboxProxy> = startSandboxProxy,
    private readonly now: () => number = Date.now
  ) {}

  enabled(): Promise<boolean> {
    return this.source.enabled().catch(() => false);
  }

  async open(identity: { sessionId?: string; callId?: string; project?: string }): Promise<ProxiedCall | null> {
    const proxy = await this.running();
    if (!proxy) return null;
    const allowlist = await this.source.effectiveAllowlist(identity.project).catch((error: unknown) => {
      this.warn(`SANDBOX-NET: could not read the allowlist: ${String(error)}`);
      return null;
    });
    if (!allowlist) return null;
    const call: SandboxCallIdentity = {
      sessionId: identity.sessionId ?? '',
      callId: identity.callId ?? randomUUID(),
      ...(identity.project ? { project: identity.project } : {}),
    };
    const record: CallRecord = { allowlist, entries: [] };
    this.calls.set(call.callId, record);
    const url = proxy.registerCall(call);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      // Revoking reports every live connection through onConnection before the record is dropped.
      proxy.revokeCall(call.callId);
      if (this.calls.get(call.callId) === record) this.calls.delete(call.callId);
    };
    return {
      launch: proxyLaunch(url),
      finish: () => {
        release();
        return [...record.entries];
      },
      seen: () => [...record.entries],
      release,
    };
  }

  async close(): Promise<void> {
    const proxy = await this.proxy?.catch(() => null);
    this.proxy = null;
    await proxy?.close();
  }

  private async running(): Promise<SandboxProxy | null> {
    if (!this.proxy) {
      if (this.failedAt !== null && this.now() - this.failedAt < START_RETRY_MS) return null;
      this.proxy = this.start({
        dataDirectory: this.dataDirectory,
        warn: this.warn,
        getAllowlist: call => this.calls.get(call.callId)?.allowlist ?? [],
        onConnection: entry => this.calls.get(entry.callId)?.entries.push(entry),
      });
    }
    try {
      return await this.proxy;
    } catch (error) {
      this.warn(`SANDBOX-NET: the proxy did not start, so network commands run outside the sandbox: ${String(error)}`);
      this.proxy = null;
      this.failedAt = this.now();
      return null;
    }
  }
}
