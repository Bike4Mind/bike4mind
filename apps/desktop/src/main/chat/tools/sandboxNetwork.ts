import { randomBytes, randomUUID } from 'node:crypto';
import { platform } from 'node:os';
import { socatPath } from './sandboxBubblewrap';
import { startProxyBridge, type ProxyBridge } from './sandboxBridge';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GITHUB_API_HOST, GITHUB_GIT_HOST, type GitHubGrant, type GitHubScope } from './githubGrant';
import { openGitHubGitServer, type GitHubGitServer } from './githubGit';
import { connectThroughProxy, openGitHubSocket, type GitHubRequestRecord, type GitHubSocket } from './githubSocket';
import { GitHubTokenCache, type GitHubCredentialSource, type GitHubCredentials } from './githubToken';
import { registerProtectedWrite } from './sandbox';
import { discoverGitHubRepos } from './sandboxHosts';
import type { SandboxDenial } from './sandboxDenials';
import {
  findAllowedHost,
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

/**
 * What `sandboxCommand` adds to a proxied launch: variables, git config entries appended to the user's own, and the
 * unix sockets its profile lets it reach by exact path (a read-grant call's gh socket).
 */
export type SandboxNetworkLaunch = {
  env: Readonly<Record<string, string>>;
  gitConfig: readonly (readonly [key: string, value: string])[];
  /** Linux only: the socket the sandbox's own network reaches the proxy through, and the proxy port it answers on. */
  bridge?: { socketPath: string; port: number };
  sockets?: readonly string[];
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
  if (!token || token === GITHUB_PLACEHOLDER_TOKEN) return text;
  const forms = [token, ...[token, `x-access-token:${token}`].map(value => Buffer.from(value).toString('base64'))];
  // Longest first, so a form that contains another is replaced whole.
  return forms
    .sort((a, b) => b.length - a.length)
    .reduce((out, form) => out.replaceAll(form, `[${GITHUB_TOKEN_ENV} redacted]`), text);
}

/**
 * What a read-grant call's gh gets instead of the login (design 4.11): its own config folder, whose only setting
 * sends every request to the call's socket, and a placeholder token, so gh sends requests at all. The real login is
 * attached by the app. `GH_HOST` keeps gh on github.com, the only host the socket serves, and the enterprise token
 * variables are blanked so a token the user exports is not in the call's environment either.
 */
export const GITHUB_PLACEHOLDER_TOKEN = 'b4m-desktop-sandbox-placeholder';

function githubReadLaunch(configDirectory: string, socket: string): Pick<SandboxNetworkLaunch, 'env' | 'sockets'> {
  return {
    env: {
      GH_CONFIG_DIR: configDirectory,
      [GITHUB_TOKEN_ENV]: GITHUB_PLACEHOLDER_TOKEN,
      GITHUB_TOKEN: GITHUB_PLACEHOLDER_TOKEN,
      GH_ENTERPRISE_TOKEN: '',
      GITHUB_ENTERPRISE_TOKEN: '',
      GH_HOST: 'github.com',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_TELEMETRY: 'false',
      GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
      GH_PROMPT_DISABLED: '1',
      // Set empty, as the launch env is laid over the user's own: no pager, browser, forced TTY,
      // repository override or bash start-up file reaches the call.
      BASH_ENV: '',
      GH_FORCE_TTY: '',
      GH_PAGER: '',
      PAGER: '',
      GH_BROWSER: '',
      BROWSER: '',
      GH_REPO: '',
    },
    sockets: [socket],
  };
}

/**
 * What a read-grant call's git gets (design 4.11): command-scope config that sends every github.com remote, https or
 * ssh, to the call's loopback server, never through the proxy (`http.<url>.proxy` empty), with no credential helper
 * for github.com or the server (the keychain is never asked), and no prompt. git applies one `insteadOf` per URL, so
 * each spelling maps straight to the server. The login is attached by the app.
 */
export function githubGitLaunch(port: number, secret: string): Pick<SandboxNetworkLaunch, 'env' | 'gitConfig'> {
  const origin = `http://127.0.0.1:${port}`;
  const rewrite = `url.${origin}/${secret}/.insteadOf`;
  return {
    env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    gitConfig: [
      [`http.${origin}/.proxy`, ''],
      [`credential.${GITHUB_HTTPS.slice(0, -1)}.helper`, ''],
      [`credential.${origin}.helper`, ''],
      ...[GITHUB_HTTPS, ...GITHUB_SSH_PREFIXES].map(prefix => [rewrite, prefix] as const),
    ],
  };
}

/** gh's config for a read-grant call: no aliases, no prompts, every request to the socket. */
function githubReadConfig(socket: string): string {
  return [
    'version: 1',
    'git_protocol: https',
    'prompt: disabled',
    `http_unix_socket: ${JSON.stringify(socket)}`,
    '',
  ].join('\n');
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
  | 'network-error'
  | 'login-withheld';

/**
 * What the approval log records for a call routed through the proxy, once it ends. `install` only for an npm-family
 * install (design 4.10): the folders it could write, in `~/` form, and whether the call ran session code.
 */
export type SandboxNetworkReport = {
  networkHosts: NetworkHost[];
  /**
   * Hosts refused on an HTTPS tunnel (443) only because no list entry matched them (`refused-host`): the ones adding
   * to the project list would let through. A port, address or rate refusal, a plain-HTTP or other-port request, or a
   * failed connection to a listed host, is not one.
   */
  unlistedHosts?: string[];
  fallback?: ProxyFallbackReason;
  install?: InstallRunReport;
  github?: GitHubRunReport;
};

/**
 * A read-grant call's gh requests (design 4.11), each as the approval log keeps it: method, path shape, whether the
 * login went with it, why, and the status. Never headers or bodies. Past `MAX_LOGGED_REQUESTS`, only counted.
 */
export type GitHubRunReport = {
  grant: GitHubGrant;
  requests: Omit<GitHubRequestRecord, 'host'>[];
  /** Requests past the cap, left out of `requests`. */
  more?: number;
};

const MAX_LOGGED_REQUESTS = 50;

export function githubRunReport(grant: GitHubGrant, records: readonly GitHubRequestRecord[]): GitHubRunReport {
  const requests = records.slice(0, MAX_LOGGED_REQUESTS).map(({ host: _host, ...request }) => request);
  const more = records.length - requests.length;
  return { grant, requests, ...(more > 0 ? { more } : {}) };
}

/** A request sent without the login (or not sent at all) whose answer was not a success. */
function withheldFailed(record: GitHubRequestRecord): boolean {
  return !record.attached && (record.status < 200 || record.status >= 300) && record.status !== 304;
}

export type InstallRunReport = { proxyWrites: string[]; sessionCode: boolean };

/**
 * The hosts the proxy refused for not being on the list, each once; see `SandboxNetworkReport.unlistedHosts`. Only
 * an HTTPS tunnel on 443 counts: the entry the allow action adds has no plain-HTTP opt-in, so it admits only 443, and
 * adding the host for a refusal on 80 or 8443 would not let the next try through.
 */
export function unlistedHosts(
  entries: readonly Pick<SandboxNetworkLogEntry, 'host' | 'decision' | 'port' | 'kind'>[]
): string[] {
  const refused = entries.filter(
    entry => entry.decision === 'refused-host' && entry.kind === 'connect' && entry.port === 443
  );
  return [...new Set(refused.map(entry => entry.host))];
}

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
  /** A read-grant call's gh requests (design 4.11). */
  github?: readonly GitHubRequestRecord[];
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
  github = [],
}: ProxiedRunEvidence): ProxyFallbackReason | null {
  if (outcome.watchStopped || outcome.timedOut) return null;
  // A gh request the read grant did not cover reached GitHub without the login and failed (a private repository
  // answers 404), whatever the exit code: a loop or a pipe can still exit 0. Running again repeats only the local
  // effects of the call's other parts, and a git fetch again, which only updates the same refs. That is sound only
  // while the scan reads every part of a read-grant call; a stage that lets unread code take this route must not run
  // it again outside on its own.
  if (github.some(withheldFailed)) return 'login-withheld';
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
  /** The call's grant; `none` unless it was opened with `grant: 'read'`. */
  grant: GitHubGrant;
  /**
   * Ends the credential and returns every connection the call made, its gh socket's requests included (kind
   * `socket`); cut connections are included.
   */
  finish: () => SandboxNetworkLogEntry[];
  /** The requests through the call's gh socket so far; empty without a read grant. */
  githubRequests: () => GitHubRequestRecord[];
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
  /** Whether the last login read, still current, found none. Reads nothing and runs nothing; logging only. */
  githubLoginKnownMissing?: () => boolean;
  /**
   * Records the project's git remote hosts for the allowlist the first time the project is used
   * (SandboxNetworkStore `fixRemoteHosts`). Awaited before a turn's first tool can run. Never throws.
   */
  fixRemoteHosts?: (project: string) => Promise<void>;
  /**
   * Fixes a chat's read-grant scope (design 4.11): the GitHub repositories of its project's remotes, read once, at
   * the chat's first turn in this run of the app. Later calls to it for the same chat change nothing, so a remote
   * the chat adds or changes does not extend the scope. Never throws.
   */
  fixChatScope?: (sessionId: string, project: string) => void;
  /** The scope `fixChatScope` fixed for a chat; empty when none was. Never throws. */
  chatScope?: (sessionId: string) => Promise<GitHubScope>;
  /**
   * A registered call, or null when the proxy or the allowlist is unavailable, or `github` or `grant` asks for a
   * login that cannot be read. Only a call opened with `github` carries the login; a call opened with `grant: 'read'`
   * gets a gh socket instead, and the login stays in the app. `writable`: the call's writable folders, where a gh is
   * never run (see `GitHubCredentialSource`). Never throws.
   */
  open: (identity: SandboxCallRequest, options?: SandboxCallOptions) => Promise<ProxiedCall | null>;
};

export type SandboxCallRequest = { sessionId?: string; callId?: string; project?: string };

/** `git`: a read-grant call with a git fetch part, which also gets a loopback server for git (`githubGitLaunch`). */
export type SandboxCallOptions = { github?: boolean; grant?: GitHubGrant; git?: boolean; writable?: readonly string[] };

type AllowlistSource = {
  enabled: () => Promise<boolean>;
  effectiveAllowlist: (project?: string) => Promise<AllowedHost[]>;
  fixRemoteHosts?: (project: string) => Promise<void>;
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

/** Chats whose scope is kept; the oldest is dropped past this. */
const MAX_CHAT_SCOPES = 500;
/** macOS refuses a unix socket path longer than 104 bytes; this leaves room for the terminator. */
const MAX_SOCKET_PATH = 100;

/** The app's one proxy, started on first use; each call gets its own credential and an allowlist snapshot. */
export class SandboxNetworkGateway implements SandboxNetworkAccess {
  private proxy: Promise<SandboxProxy> | null = null;
  private failedAt: number | null = null;
  private readonly calls = new Map<string, CallRecord>();
  private bridge: ProxyBridge | null = null;
  private readonly chatScopes = new Map<string, Promise<GitHubScope>>();
  private readonly seenChats = new Set<string>();
  private socketFolder: Promise<string> | null = null;
  private socketCount = 0;

  constructor(
    private readonly source: AllowlistSource,
    private readonly dataDirectory: string,
    private readonly warn: (message: string) => void,
    private readonly start: (options: SandboxProxyOptions) => Promise<SandboxProxy> = startSandboxProxy,
    private readonly now: () => number = Date.now,
    private readonly github: GitHubCredentialSource = new GitHubTokenCache(),
    private readonly startBridge: ((port: number) => Promise<ProxyBridge>) | null = null,
    private readonly readRepos: (project: string) => Promise<string[]> = discoverGitHubRepos,
    private readonly socketOptions: Pick<GitHubSocketOptionsBase, 'send'> & { base?: string } = {}
  ) {}

  async fixRemoteHosts(project: string): Promise<void> {
    try {
      await this.source.fixRemoteHosts?.(project);
    } catch (error) {
      this.warn(`SANDBOX-NET: could not record the project's git remote hosts: ${String(error)}`);
    }
  }

  fixChatScope(sessionId: string, project: string): void {
    // A chat's scope is read once: one dropped from the cache keeps an empty scope rather than a fresh read.
    if (this.seenChats.has(sessionId)) return;
    this.seenChats.add(sessionId);
    const scope = this.readRepos(project).then(
      repos => new Set(repos.map(repo => repo.toLowerCase())) as GitHubScope,
      (error: unknown) => {
        this.warn(`SANDBOX-NET: could not read the project's GitHub remotes: ${String(error)}`);
        return new Set<string>() as GitHubScope;
      }
    );
    this.chatScopes.set(sessionId, scope);
    if (this.chatScopes.size > MAX_CHAT_SCOPES) this.chatScopes.delete(this.chatScopes.keys().next().value as string);
  }

  async chatScope(sessionId: string): Promise<GitHubScope> {
    return (await this.chatScopes.get(sessionId)) ?? new Set();
  }

  enabled(): Promise<boolean> {
    return this.source.enabled().catch(() => false);
  }

  forgetGithubLogin(): void {
    this.github.forget?.();
  }

  githubLoginKnownMissing(): boolean {
    return this.github.knownMissing?.() ?? false;
  }

  allowedHosts(project: string): Promise<readonly AllowedHost[] | null> {
    return this.source.effectiveAllowlist(project).catch(() => null);
  }

  async githubCredentials(writable: readonly string[]): Promise<boolean> {
    return (await this.github.get(writable).catch(() => null)) !== null;
  }

  async open(identity: SandboxCallRequest, options: SandboxCallOptions = {}): Promise<ProxiedCall | null> {
    const grant: GitHubGrant = options.grant === 'read' && !options.github ? 'read' : 'none';
    const login =
      options.github || grant === 'read' ? await this.github.get(options.writable ?? []).catch(() => null) : undefined;
    if (login === null) return null;
    const github = options.github ? login : undefined;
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
    const requests: GitHubRequestRecord[] = [];
    this.calls.set(call.callId, record);
    const url = proxy.registerCall(call);
    const socket =
      grant === 'read' ? await this.openSocket(call, url, allowlist, identity, options, record, requests) : undefined;
    if (socket === null) {
      proxy.revokeCall(call.callId);
      if (this.calls.get(call.callId) === record) this.calls.delete(call.callId);
      return null;
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      // Revoking reports every live connection through onConnection before the record is dropped.
      proxy.revokeCall(call.callId);
      if (this.calls.get(call.callId) === record) this.calls.delete(call.callId);
      void socket?.close();
    };
    const base: SandboxNetworkLaunch = {
      ...proxyLaunch(url, github),
      ...(this.bridge ? { bridge: { socketPath: this.bridge.socketPath, port: proxy.port } } : {}),
    };
    return {
      launch: socket
        ? {
            ...base,
            env: { ...base.env, ...socket.launch.env },
            gitConfig: [...base.gitConfig, ...socket.launch.gitConfig],
            sockets: socket.launch.sockets,
          }
        : base,
      grant,
      finish: () => {
        release();
        return [...record.entries];
      },
      githubRequests: () => [...requests],
      release,
    };
  }

  /**
   * A read-grant call's gh socket and config folder, in the app's own folder outside every root, and with `git` its
   * loopback git server. Null when any of them cannot be made, or when the call could write the folder, so the call
   * keeps its other route.
   */
  private async openSocket(
    call: SandboxCallIdentity,
    proxyUrl: string,
    allowlist: readonly AllowedHost[],
    { sessionId }: SandboxCallRequest,
    options: SandboxCallOptions,
    record: CallRecord,
    requests: GitHubRequestRecord[]
  ): Promise<{
    launch: Pick<SandboxNetworkLaunch, 'env' | 'gitConfig' | 'sockets'>;
    close: () => Promise<void>;
  } | null> {
    const writable = options.writable ?? [];
    let server: GitHubSocket | undefined;
    try {
      const folder = await this.ensureSocketFolder();
      if (writable.some(root => isWithinFolder(root, folder))) return null;
      const name = String(++this.socketCount);
      const configDirectory = join(folder, name);
      const path = join(folder, `${name}.s`);
      if (Buffer.byteLength(path) > MAX_SOCKET_PATH) return null;
      await mkdir(configDirectory, { mode: 0o700 });
      await writeFile(join(configDirectory, 'config.yml'), githubReadConfig(path), { mode: 0o600 });
      const scope = sessionId ? await this.chatScope(sessionId) : new Set<string>();
      const startedAt = this.now();
      const login = async (): Promise<string | null> =>
        (await this.github.get(writable).catch(() => null))?.token ?? null;
      const onRequest = (request: GitHubRequestRecord): void => {
        requests.push(request);
        // Another host went through the proxy, which records that connection itself.
        if (request.host === GITHUB_API_HOST || request.host === GITHUB_GIT_HOST) {
          record.entries.push(socketEntry(call, request, startedAt, this.now()));
        }
      };
      const socket = await openGitHubSocket({
        path,
        grant: 'read',
        scope,
        login,
        apiAllowed: findAllowedHost(allowlist, GITHUB_API_HOST) !== undefined,
        onRequest,
        connectOther: host => connectThroughProxy(proxyUrl, host),
        ...(this.socketOptions.send ? { send: this.socketOptions.send } : {}),
      });
      server = socket;
      const secret = randomBytes(24).toString('base64url');
      const gitServer: GitHubGitServer | undefined = options.git
        ? await openGitHubGitServer({
            secret,
            scope,
            login,
            allowed: findAllowedHost(allowlist, GITHUB_GIT_HOST) !== undefined,
            onRequest,
            ...(this.socketOptions.send ? { send: this.socketOptions.send } : {}),
          })
        : undefined;
      const gh = githubReadLaunch(configDirectory, path);
      const git = gitServer ? githubGitLaunch(gitServer.port, secret) : { env: {}, gitConfig: [] };
      return {
        launch: { env: { ...gh.env, ...git.env }, gitConfig: git.gitConfig, sockets: gh.sockets },
        close: async () => {
          await socket.close().catch(() => undefined);
          await gitServer?.close().catch(() => undefined);
          await rm(configDirectory, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    } catch (error) {
      await server?.close().catch(() => undefined);
      this.warn(`SANDBOX-NET: could not open the gh socket, so the call keeps its other route: ${String(error)}`);
      return null;
    }
  }

  /** One folder per launch of the app, short enough for socket paths, which sandboxed commands may not write. */
  private ensureSocketFolder(): Promise<string> {
    this.socketFolder ??= (async () => {
      const folder = await realpath(await mkdtemp(join(this.socketOptions.base ?? '/private/tmp', 'b4m-gh-')));
      registerProtectedWrite(folder);
      return folder;
    })();
    const pending = this.socketFolder;
    pending.catch(() => {
      if (this.socketFolder === pending) this.socketFolder = null;
    });
    return pending;
  }

  async close(): Promise<void> {
    const proxy = await this.proxy?.catch(() => null);
    this.proxy = null;
    const bridge = this.bridge;
    this.bridge = null;
    await bridge?.close();
    await proxy?.close();
    const folder = await this.socketFolder?.catch(() => null);
    this.socketFolder = null;
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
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

type GitHubSocketOptionsBase = Parameters<typeof openGitHubSocket>[0];

function isWithinFolder(root: string, folder: string): boolean {
  const parent = root.endsWith('/') ? root : `${root}/`;
  return folder === root || folder.startsWith(parent);
}

/** A gh socket request as a connection of the call, so routing and the fallback see it like proxy traffic. */
function socketEntry(
  call: SandboxCallIdentity,
  request: GitHubRequestRecord,
  startedAt: number,
  now: number
): SandboxNetworkLogEntry {
  const refused = request.reason === 'refused-host';
  return {
    ts: new Date(now).toISOString(),
    sessionId: call.sessionId,
    callId: call.callId,
    ...(call.project ? { project: call.project } : {}),
    host: request.host,
    port: 443,
    kind: 'socket',
    decision: refused ? 'refused-host' : 'allowed',
    method: request.method,
    bytesToServer: 0,
    bytesFromServer: 0,
    durationMs: Math.max(0, now - startedAt),
  };
}
