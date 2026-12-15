import { randomUUID } from 'node:crypto';
import { platform } from 'node:os';
import { socatPath } from './sandboxBubblewrap';
import { startProxyBridge, type ProxyBridge } from './sandboxBridge';
import { GitHubTokenCache, type GitHubCredentialSource, type GitHubCredentials } from './githubToken';
import type { SandboxDenial } from './sandboxDenials';
import {
  startSandboxProxy,
  type AllowedHost,
  type SandboxCallIdentity,
  type SandboxNetworkLogEntry,
  type SandboxProxy,
  type SandboxProxyOptions,
} from './sandboxProxy';
import { GITHUB_SSH_PREFIXES, isHarmlessDenial, looksLikeSandboxFailure } from './sandboxRouting';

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
  /** Linux only: the socket the sandbox's own network reaches the proxy through, and the proxy port it answers on. */
  bridge?: { socketPath: string; port: number };
};

/** The one host whose login proxied calls get, through `gh`'s token (design 4.7). */
const GITHUB_HTTPS = 'https://github.com/';
const GITHUB_TOKEN_ENV = 'GH_TOKEN';

/**
 * The GitHub login of a proxied call that needs it: `GH_TOKEN` for gh, gh as git's credential helper for github.com
 * (the empty entry first drops any helper from the user's own config, such as the keychain one the sandbox cannot
 * reach), and the rewrite of ssh GitHub remotes to https. All command scope, so the user's git config is unchanged.
 */
function githubLaunch(credentials: GitHubCredentials): Pick<SandboxNetworkLaunch, 'env' | 'gitConfig'> {
  const helper = `credential.${GITHUB_HTTPS.slice(0, -1)}.helper`;
  return {
    env: { [GITHUB_TOKEN_ENV]: credentials.token },
    gitConfig: [
      [helper, ''],
      [helper, `!${credentials.gh} auth git-credential`],
      ...GITHUB_SSH_PREFIXES.map(prefix => [`url.${GITHUB_HTTPS}.insteadOf`, prefix] as const),
    ],
  };
}

/**
 * `text` with the GitHub token a launch carried replaced. It covers the literal token and the base64 of the token
 * and of `x-access-token:<token>` (the Basic form git can print in a trace), and nothing else: a command that
 * reshapes the value some other way is not caught here.
 */
export function redactLaunchSecrets(text: string, launch: Pick<SandboxNetworkLaunch, 'env'> | undefined): string {
  const token = launch?.env[GITHUB_TOKEN_ENV];
  if (!token) return text;
  const forms = [token, ...[token, `x-access-token:${token}`].map(value => Buffer.from(value).toString('base64'))];
  // Longest first, so a form that contains another is replaced whole.
  return forms
    .sort((a, b) => b.length - a.length)
    .reduce((out, form) => out.replaceAll(form, `[${GITHUB_TOKEN_ENV} redacted]`), text);
}

export function proxyLaunch(proxyUrl: string, github?: GitHubCredentials): SandboxNetworkLaunch {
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
  // Command scope, so a `http.proxy` in the user's own git config cannot send git around the proxy. Git hands the
  // per-call proxy login to its credential helpers once it is accepted; the empty entry drops the user's own for the
  // proxy address, since a keychain helper would wait on a keychain the sandbox cannot reach.
  const proxyHelper = `credential.${new URL(proxyUrl).origin}.helper`;
  const launch: SandboxNetworkLaunch = {
    env,
    gitConfig: [
      ['http.proxy', proxyUrl],
      [proxyHelper, ''],
    ],
  };
  if (!github) return launch;
  const login = githubLaunch(github);
  return { env: { ...launch.env, ...login.env }, gitConfig: [...launch.gitConfig, ...login.gitConfig] };
}

/** One host a proxied call reached or was refused; `allowed` when any of its connections to it was. */
export type NetworkHost = { host: string; allowed: boolean };

/** Why a proxied run was not the result: no proxy or launch, or the run failed in a way routing outside may avoid. */
export type ProxyFallbackReason =
  | 'proxy-unavailable'
  | 'credentials-unavailable'
  | 'launch-failed'
  | 'refused'
  | 'sandbox-denied'
  | 'no-proxy-traffic'
  | 'network-error';

/**
 * What the approval log records for a call routed through the proxy, once it ends. `install` only for an npm-family
 * install (design 4.10): the folders it could write, in `~/` form, and whether the call ran session code.
 */
export type SandboxNetworkReport = {
  networkHosts: NetworkHost[];
  fallback?: ProxyFallbackReason;
  install?: InstallRunReport;
};

export type InstallRunReport = { proxyWrites: string[]; sessionCode: boolean };

export function networkHosts(entries: readonly Pick<SandboxNetworkLogEntry, 'host' | 'decision'>[]): NetworkHost[] {
  const hosts = new Map<string, boolean>();
  for (const { host, decision } of entries) hosts.set(host, (hosts.get(host) ?? false) || decision === 'allowed');
  return [...hosts].map(([host, allowed]) => ({ host, allowed }));
}

/**
 * Output of a client that could not reach or talk through the proxy (refused, unauthenticated, unresolved, cut, TLS),
 * or that had no credential: inside the sandbox the keychain is unreadable, so a call signed in outside is not here.
 */
const NETWORK_FAILURE_SIGNS =
  /\b40[137]\b|proxy|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|getaddrinfo|could not resolve|nodename nor servname|connection refused|connection reset|network is unreachable|failed to connect|unable to access|timed out|SSL|\bTLS\b|certificate|handshake|could not read (username|password)|authentication (failed|required)|bad credentials|gh auth login|keychain|rate limit/i;

export type ProxiedRunEvidence = {
  outcome: { exitCode: number | null; timedOut: boolean; watchStopped: boolean; stdout: string; stderr: string };
  connections: readonly Pick<SandboxNetworkLogEntry, 'host' | 'decision'>[];
  /** What the sandbox denied during the run; null when unknown. */
  denials: readonly SandboxDenial[] | null;
  /** An npm-family install (design 4.10): its scripts often ignore a failed download or write and still exit 0. */
  install?: boolean;
};

/**
 * Whether a finished proxied run must be run again outside the sandbox, and why. A failure is kept only when it
 * plainly had nothing to do with the route: every connection went through the proxy and was allowed, the sandbox
 * denied nothing that matters, and the output shows no network or credential trouble. A success is kept unless the
 * proxy refused everything it tried (`curl -s URL | jq` exits 0 on an empty body). A timeout is kept, since running
 * again would double the wait. The run again repeats any side effect the first attempt had, which is why a
 * success that reached anything is never repeated, except an install's: one that exits 0 still runs again when
 * any host was refused or the sandbox denied a write that matters, since a silently broken install is worse than a
 * second run.
 */
export function proxiedRunFallback({
  outcome,
  connections,
  denials,
  install = false,
}: ProxiedRunEvidence): ProxyFallbackReason | null {
  if (outcome.watchStopped || outcome.timedOut) return null;
  const refused = connections.filter(entry => entry.decision !== 'allowed');
  if (outcome.exitCode === 0 && install) {
    if (refused.length > 0) return 'refused';
    return denials?.some(denial => !isHarmlessDenial(denial) && !isStoreLinkDenial(denial)) ? 'sandbox-denied' : null;
  }
  if (outcome.exitCode === 0) return refused.length > 0 && refused.length === connections.length ? 'refused' : null;
  if (refused.length > 0) return 'refused';
  const blocking =
    denials === null ? looksLikeSandboxFailure(outcome) : denials.some(denial => !isHarmlessDenial(denial));
  if (blocking) return 'sandbox-denied';
  if (connections.length === 0) return 'no-proxy-traffic';
  if (NETWORK_FAILURE_SIGNS.test(outcome.stderr) || NETWORK_FAILURE_SIGNS.test(outcome.stdout)) return 'network-error';
  return null;
}

/**
 * The sandbox refuses a hard link to a file outside the call's own writes (`forbidden-link-priv`), so pnpm, which
 * links from its store, copies instead: the install is whole, so such a denial is no reason to run it again.
 */
function isStoreLinkDenial(denial: SandboxDenial): boolean {
  return denial.operation.startsWith('forbidden-link-priv');
}

/** One call registered with the proxy. */
export type ProxiedCall = {
  launch: SandboxNetworkLaunch;
  /** Ends the credential and returns every connection the call made; cut connections are included. */
  finish: () => SandboxNetworkLogEntry[];
  /** Ends the credential; idempotent. */
  release: () => void;
};

/** What a shell tool needs from the app to route a call through the proxy. */
export type SandboxNetworkAccess = {
  /** The `sandboxNetwork` preference; false when it cannot be read. */
  enabled: () => Promise<boolean>;
  /**
   * Whether a GitHub login can be handed to proxied calls (design 4.7); absent means it cannot. Never throws.
   * Asked only for a call that names gh or a GitHub remote, so other calls never run gh to find out.
   */
  githubCredentials?: (writable: readonly string[]) => Promise<boolean>;
  /** The hosts a call in `project` could reach, for classifying a resolved git remote; null when unreadable. Never throws. */
  allowedHosts?: (project: string) => Promise<readonly AllowedHost[] | null>;
  /** Drops the cached GitHub login, so the next call reads it again (after a `gh auth` call). */
  forgetGithubLogin?: () => void;
  /**
   * A registered call, or null when the proxy or the allowlist is unavailable, or `github` asks for a login that
   * cannot be read. Only a call opened with `github` carries the login. `writable`: the call's writable folders, where
   * a gh is never run (see `GitHubCredentialSource`). Never throws.
   */
  open: (
    identity: SandboxCallRequest,
    options?: { github?: boolean; writable?: readonly string[] }
  ) => Promise<ProxiedCall | null>;
};

export type SandboxCallRequest = { sessionId?: string; callId?: string; project?: string };

type AllowlistSource = {
  enabled: () => Promise<boolean>;
  effectiveAllowlist: (project?: string) => Promise<AllowedHost[]>;
};

type CallRecord = { allowlist: readonly AllowedHost[]; entries: SandboxNetworkLogEntry[] };

/**
 * Starts the bridge a Linux sandbox reaches the proxy through. It throws when this machine cannot relay to it (no
 * socat), which leaves the proxy unavailable, so network calls route outside as they do without the proxy route.
 */
async function startLinuxBridge(port: number): Promise<ProxyBridge> {
  if (!socatPath()) throw new Error('the Linux sandbox relays network through socat, which is not installed');
  return startProxyBridge(port);
}

/** The bridge the app's gateway starts on this machine, or null where the sandbox shares the host's loopback with the proxy (macOS). */
export const platformProxyBridge = (): ((port: number) => Promise<ProxyBridge>) | null =>
  platform() === 'linux' ? startLinuxBridge : null;

/** The app's one proxy, started on first use; each call gets its own credential and an allowlist snapshot. */
export class SandboxNetworkGateway implements SandboxNetworkAccess {
  private proxy: Promise<SandboxProxy> | null = null;
  private failedAt: number | null = null;
  private readonly calls = new Map<string, CallRecord>();
  private bridge: ProxyBridge | null = null;

  constructor(
    private readonly source: AllowlistSource,
    private readonly dataDirectory: string,
    private readonly warn: (message: string) => void,
    private readonly start: (options: SandboxProxyOptions) => Promise<SandboxProxy> = startSandboxProxy,
    private readonly now: () => number = Date.now,
    private readonly github: GitHubCredentialSource = new GitHubTokenCache(),
    private readonly startBridge: ((port: number) => Promise<ProxyBridge>) | null = null
  ) {}

  enabled(): Promise<boolean> {
    return this.source.enabled().catch(() => false);
  }

  forgetGithubLogin(): void {
    this.github.forget?.();
  }

  allowedHosts(project: string): Promise<readonly AllowedHost[] | null> {
    return this.source.effectiveAllowlist(project).catch(() => null);
  }

  async githubCredentials(writable: readonly string[]): Promise<boolean> {
    return (await this.github.get(writable).catch(() => null)) !== null;
  }

  async open(
    identity: SandboxCallRequest,
    options: { github?: boolean; writable?: readonly string[] } = {}
  ): Promise<ProxiedCall | null> {
    const github = options.github ? await this.github.get(options.writable ?? []).catch(() => null) : undefined;
    if (github === null) return null;
    const proxy = await this.running();
    if (!proxy) return null;
    const allowlist = await this.source.effectiveAllowlist(identity.project).catch((error: unknown) => {
      this.warn(`SANDBOX-NET: could not read the allowlist: ${String(error)}`);
      return null;
    });
    if (!allowlist) return null;
    const call: SandboxCallIdentity = {
      sessionId: identity.sessionId ?? '',
      // Scoped to the session: a provider may reuse ids like `call_0`, and registering an id revokes its holder.
      callId: identity.callId && identity.sessionId ? `${identity.sessionId}/${identity.callId}` : randomUUID(),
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
      launch: {
        ...proxyLaunch(url, github),
        ...(this.bridge ? { bridge: { socketPath: this.bridge.socketPath, port: proxy.port } } : {}),
      },
      finish: () => {
        release();
        return [...record.entries];
      },
      release,
    };
  }

  async close(): Promise<void> {
    const proxy = await this.proxy?.catch(() => null);
    this.proxy = null;
    const bridge = this.bridge;
    this.bridge = null;
    await bridge?.close();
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
      }).then(async proxy => {
        if (!this.startBridge) return proxy;
        try {
          this.bridge = await this.startBridge(proxy.port);
        } catch (error) {
          await proxy.close();
          throw error;
        }
        return proxy;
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
