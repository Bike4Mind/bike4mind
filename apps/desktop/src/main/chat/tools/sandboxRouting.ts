import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { wslLocation } from '../../wsl/wslPath';
import { isWithin } from './paths';
import { protectedPlacesCreatable, sandboxAvailable } from './sandbox';
import type { SandboxDenial } from './sandboxDenials';
import {
  placeSpellings,
  type InstallCallFacts,
  type InstallDecision,
  type InstallDeferral,
  type NpmFamilyPart,
} from './sandboxInstalls';
import { githubRepoOf } from './sandboxHosts';
import { readOnlyGh, readOnlyGit, scanNotFullyRead, wordValue, type ShellCommand, type ShellScan } from './shellScan';
import type { ToolContext } from './types';

/**
 * Which shell commands run under the sandbox (sandbox.ts), decided once at approval and carried to the run.
 *
 * The sandbox has no network beyond this computer, so a command that plainly needs it runs outside, through the
 * approval gate as before. Everything else runs inside: a program this table does not know is contained rather
 * than trusted, and if it needed the network after all it fails, and the model may ask to run it unsandboxed.
 */

/** Programs whose ordinary use reaches another computer. */
const NETWORK_PROGRAMS = new Set([
  'aws',
  'az',
  'brew',
  'bunx',
  'curl',
  'dig',
  'docker',
  'firebase',
  'fly',
  'flyctl',
  'ftp',
  'gcloud',
  'gem',
  'gh',
  'gradle',
  'gradlew',
  'gsutil',
  'helm',
  'heroku',
  'host',
  'http',
  'https',
  'kubectl',
  'mvn',
  'nc',
  'ncat',
  'netcat',
  'netlify',
  'npx',
  'nslookup',
  'ping',
  'ping6',
  'pipx',
  'pnpx',
  'pod',
  'podman',
  'pulumi',
  'rclone',
  'scp',
  'sftp',
  'ssh',
  'sst',
  'telnet',
  'terraform',
  'tofu',
  'traceroute',
  'uvx',
  'vercel',
  'wget',
  'whois',
  'wrangler',
  'xh',
  'yt-dlp',
]);

const PACKAGE_NETWORK = new Set([
  'add',
  'audit',
  'ci',
  'create',
  'dlx',
  'i',
  'info',
  'install',
  'login',
  'outdated',
  'publish',
  'up',
  'update',
  'upgrade',
  'view',
  'whoami',
  'x',
]);

/** Subcommands that reach another computer, per program. */
const NETWORK_SUBCOMMANDS = new Map<string, ReadonlySet<string>>([
  ['git', new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote', 'submodule', 'remote', 'send-email', 'lfs'])],
  ['npm', PACKAGE_NETWORK],
  ['pnpm', PACKAGE_NETWORK],
  ['yarn', PACKAGE_NETWORK],
  ['bun', PACKAGE_NETWORK],
  ['pip', new Set(['install', 'download'])],
  ['pip3', new Set(['install', 'download'])],
  ['uv', new Set(['add', 'sync', 'lock', 'pip', 'tool'])],
  ['poetry', new Set(['add', 'install', 'lock', 'update'])],
  ['cargo', new Set(['add', 'fetch', 'install', 'login', 'publish', 'search', 'update'])],
  ['go', new Set(['get', 'install', 'mod'])],
  ['swift', new Set(['package'])],
  ['composer', new Set(['install', 'require', 'update'])],
  ['bundle', new Set(['install', 'update'])],
]);

/**
 * Programs that start an OS sandbox of their own. macOS refuses a second profile inside a first, so under either
 * of ours they fail (a SwiftPM manifest, an Xcode build, a Nix build): a call made only of them runs with no
 * profile, like a network program, and asks nothing for it. Any other part keeps the guard for the whole call.
 */
const NESTING_PROGRAMS = new Set([
  'bazel',
  'bazelisk',
  'darwin-rebuild',
  'home-manager',
  'nix-build',
  'nix-env',
  'nix-store',
  'xcodebuild',
]);

/**
 * Subcommands that build in an OS sandbox of their own; the rest launch arbitrary programs and keep the guard:
 * `nix run` and `nix develop`, and `swift <file>.swift` or `swiftc`, which compile or run code and start no sandbox
 * of their own.
 */
const NESTING_SUBCOMMANDS = new Map<string, ReadonlySet<string>>([
  ['nix', new Set(['build', 'flake', 'eval', 'store', 'profile'])],
  ['swift', new Set(['build', 'test', 'run', 'package'])],
]);

/** Parts that move around without running anything, allowed beside a nesting program. */
const NESTING_COMPANIONS = new Set(['cd']);

/** Leading words that run the next word as the program. */
const WRAPPERS = new Set(['command', 'env', 'exec', 'nice', 'nohup', 'time']);

/** Wrapper flags whose value is the next word (`env -u NAME`, `nice -n 10`). */
const WRAPPER_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-P', '-n', '--adjustment', '-a']);

/**
 * Per program, the options before the subcommand whose value is the next word, so `git -C ../other push`
 * reads `push` and `pnpm --filter web add zod` reads `add`. The `--flag=value` form is one word already.
 */
const VALUE_OPTIONS = new Map<string, ReadonlySet<string>>([
  ['gh', new Set(['-R', '--repo'])],
  ['git', new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])],
  ['npm', new Set(['--prefix', '-w', '--workspace'])],
  ['pnpm', new Set(['-C', '--dir', '-F', '--filter', '--workspace-dir'])],
  ['yarn', new Set(['--cwd'])],
  ['bun', new Set(['--cwd'])],
  ['uv', new Set(['--directory', '--project'])],
  ['poetry', new Set(['-C', '--directory', '-P', '--project'])],
  ['cargo', new Set(['-C', '-Z', '--config', '--manifest-path'])],
  ['go', new Set(['-C'])],
  ['swift', new Set(['--package-path'])],
  ['composer', new Set(['-d', '--working-dir'])],
]);

/** Programs whose bare form installs: `yarn` alone is `yarn install`. */
const BARE_INSTALLS = new Set(['yarn']);

/** Programs the scan names as sending data that the tables above leave to their arguments. */
const SENDING_PROGRAMS = new Set(['rsync', 'socat']);

/**
 * Whether one of the scan's outbound reasons names a program that talks to another computer. The rest
 * (`eval`, `bash -c`, `python -c`, a script read from stdin) are code the scan cannot read, which the
 * sandbox contains rather than trusts.
 */
function sendsOverNetwork(reason: string): boolean {
  const program = basename(reason.split(/\s+/)[0] ?? '');
  return NETWORK_PROGRAMS.has(program) || NETWORK_SUBCOMMANDS.has(program) || SENDING_PROGRAMS.has(program);
}

/**
 * The parts the route is read from. As with xargs, a program find runs does not choose the route: it stays where the
 * rest of the call runs, unless it is an outbound reason. Checks that grant or refuse a login read every part instead.
 */
function routingCommands(scan: ShellScan): ShellScan['commands'] {
  return scan.commands.filter(entry => !entry.runByFind);
}

/** Why `scan` needs the network, or null when nothing in it plainly does. */
export function networkReason(scan: ShellScan, includeNpmPack = true): string | null {
  const sending = scan.outbound.find(reason => sendsOverNetwork(reason) && (includeNpmPack || reason !== 'npm pack'));
  if (sending) return sending;
  if (scan.remoteTree) return 'a clone from another computer';
  for (const entry of routingCommands(scan)) {
    const reason = commandNetworkReason(entry.text);
    if (reason && (includeNpmPack || reason !== 'npm pack')) return reason;
  }
  return null;
}

/**
 * Network programs that cannot run through the sandbox proxy (design 4.6): raw or non-HTTP clients, daemons
 * reached over a socket the profile does not allow, tools whose credentials live in guarded folders, and JVM
 * tools that ignore the proxy variables. Database CLIs are listed so a call that mixes one with a proxyable
 * program is not mistaken for proxyable; on their own they are not network programs today and stay inside.
 */
const NOT_PROXYABLE_PROGRAMS = new Set([
  'aws',
  'az',
  'cqlsh',
  'dig',
  'docker',
  'ftp',
  'gcloud',
  'gradle',
  'gradlew',
  'gsutil',
  'helm',
  'host',
  'kubectl',
  'mariadb',
  'mongodump',
  'mongorestore',
  'mongosh',
  'mvn',
  'mysql',
  'mysqldump',
  'nc',
  'ncat',
  'netcat',
  'nslookup',
  'ping',
  'ping6',
  'podman',
  'psql',
  'pg_dump',
  'pg_restore',
  'pulumi',
  'redis-cli',
  'rsync',
  'scp',
  'sftp',
  'socat',
  'ssh',
  'telnet',
  'terraform',
  'tofu',
  'traceroute',
  'whois',
]);

/**
 * Clients that log in from `~/.netrc` unasked, which the full profile makes unreadable (sandbox.ts). HTTPie exits 0 on
 * a 401, so no fallback would follow: with that file present they keep the outside route.
 */
const NETRC_PROGRAMS = new Set(['http', 'https', 'wget', 'xh']);

/** `gh run` forms whose bodies come from per-run storage hosts that no exact allowlist entry covers. */
const GH_RUN_LOG_FLAGS = new Set(['--log', '--log-failed']);

/** How a call's network parts could run: `none` when it has no network part. */
export type NetworkNeed = 'none' | 'proxyable' | 'not-proxyable';

/**
 * The ssh spellings of GitHub remotes that a proxied call's per-call `insteadOf` rewrite turns into https (design
 * 4.5, sandboxNetwork.ts). Exact prefixes, as git matches them: any other ssh spelling is not rewritten.
 */
export const GITHUB_SSH_PREFIXES = ['git@github.com:', 'ssh://git@github.com/'] as const;

function isGitHubSshRemote(arg: string): boolean {
  return GITHUB_SSH_PREFIXES.some(prefix => arg.startsWith(prefix) && arg.length > prefix.length);
}

function isGitHubHttpsRemote(arg: string): boolean {
  return /^https:\/\/github\.com\//i.test(arg);
}

/** Every remote a git command names is https, or an ssh GitHub remote the rewrite turns into https. */
function isGitRemoteProxyable(args: readonly string[]): boolean {
  const sshLike = (arg: string) =>
    /^ssh:\/\//i.test(arg) || /^[\w.-]+@[\w.-]+:/.test(arg) || /^[\w.-]+\.[\w.-]+:(?!\/\/)/.test(arg);
  const remotes = args.filter(arg => /^https?:\/\//i.test(arg) || sshLike(arg));
  return remotes.length > 0 && remotes.every(arg => /^https?:\/\//i.test(arg) || isGitHubSshRemote(arg));
}

/** git options that take no value, so the word after them is not a remote name. */
const GIT_FLAG_ONLY_OPTIONS = new Set([
  '-f',
  '--force',
  '-p',
  '--prune',
  '-n',
  '--dry-run',
  '-q',
  '--quiet',
  '-v',
  '--verbose',
  '-t',
  '--tags',
  '--no-tags',
  '--ff-only',
  '--no-ff',
  '--rebase',
  '--no-rebase',
  '--autostash',
  '--no-autostash',
  '--no-edit',
  '--prune-tags',
  '--heads',
  '--refs',
  '--exit-code',
  '--no-recurse-submodules',
  '--progress',
  '-a',
  '--append',
  '--unshallow',
]);
const GIT_REMOTE_NAME_COMMANDS = new Set(['fetch', 'pull', 'ls-remote']);
/** Characters that bash passes through unchanged; a word with any other may expand to something else. */
export const PLAIN_GIT_WORD = /^[A-Za-z0-9_.:/+@=^-]*$/;
const GIT_REMOTE_NAME = /^[A-Za-z0-9_][\w.-]*$/;

/**
 * The remote a git `fetch`, `pull` or `ls-remote` names: `{ name }`, or `{ name: null }` when it names none so the
 * branch's upstream applies. Null when the part is another form, already names a URL or path, or has an option that
 * could point git elsewhere or whose value this cannot tell from a remote. Push is never resolved.
 */
export function namedGitRemote(args: readonly string[]): { name: string | null } | null {
  if (args.some(arg => GIT_REFUSED_OPTION.test(arg))) return null;
  // Only plain words resolve: quotes, escapes, braces and globs can hand git a different word than the one compared.
  if (!args.every(arg => PLAIN_GIT_WORD.test(arg))) return null;
  const at = leadingSubcommandIndex(args, new Set(), GIT_LEADING_FLAGS);
  const sub = at === undefined ? undefined : args[at];
  if (at === undefined || sub === undefined || !GIT_REMOTE_NAME_COMMANDS.has(sub)) return null;
  const rest = args.slice(at + 1);
  // Options before the remote must take no value. Words after it must be refspecs: an option there (`--multiple`)
  // can make git contact more remotes than the one resolved.
  const remoteAt = rest.findIndex(word => !word.startsWith('-'));
  const optionsBefore = remoteAt === -1 ? rest : rest.slice(0, remoteAt);
  if (!optionsBefore.every(word => GIT_FLAG_ONLY_OPTIONS.has(word))) return null;
  if (remoteAt === -1) return { name: null };
  if (rest.slice(remoteAt + 1).some(word => word.startsWith('-'))) return null;
  return GIT_REMOTE_NAME.test(rest[remoteAt] as string) ? { name: rest[remoteAt] as string } : null;
}

/** The part's words with the remote it names (or implies) replaced by its resolved URLs; `args` when none. */
export function withResolvedRemote(args: readonly string[], urls: readonly string[] | undefined): readonly string[] {
  const remote = namedGitRemote(args);
  if (!remote || !urls || urls.length === 0) return args;
  const proxyableUrl = (url: string) => /^https:\/\//i.test(url) || isGitHubSshRemote(url);
  if (!urls.every(proxyableUrl)) return args;
  return remote.name === null ? [...args, ...urls] : args.flatMap(word => (word === remote.name ? urls : [word]));
}

/** The URLs `gitRemoteUrlsFor` resolved for the parts of a scan that name a remote, by part. */
export type GitRemoteUrls = ReadonlyMap<ShellCommand, readonly string[]>;

/** Whether one simple command's network use can go through the proxy; only called for a network part. */
function commandProxyable(program: string, args: readonly string[]): boolean {
  if (NOT_PROXYABLE_PROGRAMS.has(program)) return false;
  if (NETRC_PROGRAMS.has(program) && existsSync(join(homedir(), '.netrc'))) return false;
  // A remote not spelled as a URL (a remote name) may be ssh, and other ssh remotes have no https login to use.
  if (program === 'git') return isGitRemoteProxyable(args);
  if (program === 'gh') {
    if (subcommandOf('gh', args) !== 'run') return true;
    const afterRun = args.slice(args.indexOf('run') + 1);
    const action = subcommandOf('gh', afterRun);
    if (action === 'download') return false;
    return !(action === 'view' && afterRun.some(arg => GH_RUN_LOG_FLAGS.has(arg)));
  }
  return true;
}

/**
 * Whether the network parts of `scan` all go through the sandbox proxy. Classification only: a call is never
 * routed differently because of it unless `proxyRouting` says the preference and the proxy allow it.
 */
export function networkNeed(scan: ShellScan, remotes?: GitRemoteUrls, sandboxOnly = false): NetworkNeed {
  let any = false;
  let unreadCode = false;
  for (const reason of scan.outbound) {
    if (!sendsOverNetwork(reason)) {
      // `eval`, `bash -c`, a script piped to a shell: code the scan cannot read.
      unreadCode = true;
      continue;
    }
    any = true;
    const program = basename(reason.split(/\s+/)[0] ?? '');
    if (NOT_PROXYABLE_PROGRAMS.has(program) || program === 'git') return 'not-proxyable';
  }
  if (scan.remoteTree) return 'not-proxyable';
  for (const entry of routingCommands(scan)) {
    const parsed = programOf(entry.text);
    if (!parsed) continue;
    const networked = commandNetworkReason(entry.text) !== null || NOT_PROXYABLE_PROGRAMS.has(parsed.program);
    if (!networked) continue;
    any = true;
    const args = parsed.program === 'git' ? withResolvedRemote(parsed.args, remotes?.get(entry)) : parsed.args;
    if (!commandProxyable(parsed.program, args)) return 'not-proxyable';
  }
  if (!any) return 'none';
  // The full profile contains unresolved paths, but it cannot tell what unread code sends over the proxy.
  if (sandboxOnly) {
    const unreadProgram =
      unreadCode ||
      scan.unreadCode ||
      scan.startupCode ||
      scan.programPathUnplaced ||
      scan.commands.some(entry => entry.opaque !== undefined);
    return unreadProgram || scan.argumentsAfterRedirect || gitUnread(scan) ? 'not-proxyable' : 'proxyable';
  }
  // The always-ask checks cover only the parts the scan reads, so an unread part could do what they would stop.
  const unread = unreadCode || scanNotFullyRead(scan) || gitUnread(scan);
  return unread ? 'not-proxyable' : 'proxyable';
}

/**
 * Whether a proxied call gets the GitHub login (design 4.7): `required` when it cannot work without one (gh, or an
 * ssh GitHub remote, which the rewrite turns into https), `optional` when a git part names a GitHub https remote,
 * which a public repository serves signed out, and `none` for anything else, which never gets the token.
 *
 * A `required` call gets the same login it has on its other route, outside the sandbox, and inside it reaches only
 * the allowed hosts. An `optional` call runs inside without the login, so it gets one only when it is git alone.
 * Either gets it only when `githubLoginAllowed` holds: the call is made only of cd and listed gh and git commands.
 */
export type GitHubLoginUse = 'none' | 'optional' | 'required';

const OPTIONAL_LOGIN_COMPANIONS = new Set(['cd']);

export function githubLoginUse(scan: ShellScan, remotes?: GitRemoteUrls): GitHubLoginUse {
  let use: GitHubLoginUse = 'none';
  let gitAlone = true;
  for (const entry of routingCommands(scan)) {
    const parsed = programOf(entry.text);
    if (!parsed) {
      gitAlone = false;
      continue;
    }
    if (parsed.program === 'gh') return 'required';
    const companion = OPTIONAL_LOGIN_COMPANIONS.has(parsed.raw);
    if (parsed.program !== 'git' && !companion) gitAlone = false;
    if (parsed.program !== 'git' || commandNetworkReason(entry.text) === null) continue;
    const args = withResolvedRemote(parsed.args, remotes?.get(entry));
    if (args.some(isGitHubSshRemote)) return 'required';
    if (args.some(isGitHubHttpsRemote)) use = 'optional';
  }
  return use === 'optional' && !gitAlone ? 'none' : use;
}

/**
 * Whether a call may get the GitHub login at all. Either rule below admits it; anything else keeps the route it has
 * without the login. Neither admits a text filter: a call with one gets the login only through the read grant
 * (`githubReadGrant`), where no process in the call holds the token.
 *
 * - Today's rule (`githubLoginRawRule`): the call is made only of cd and of gh and git parts that each run a listed
 *   subcommand (`ghLoginPart`, `gitLoginPart`), each fully read and run by bare name; the raw script does not change
 *   how a name is looked up (an assignment such as `PATH=` or `GH_HOST=`, a function or an alias) and does not name
 *   a token variable. A call whose gh part has a character bash may expand outside quotes
 *   (`expandsOutsideQuotes`), or a jq or template option, must also fit `plainScript`'s grammar, which refuses every
 *   such character, so each gh word, option names and filters included, reaches gh as written.
 * - The scanned-words rule (`githubLoginWordsRule`): the same checks run over the words bash hands each program, so
 *   literal text inside a quoted argument no longer refuses the call.
 *
 * Either way, no gh or jq part may read the environment (`readsEnvironment`), nor send a file from outside the granted
 * roots and temp dirs (`sendsFromOutside`). One from a protected place keeps the call outside as a protected write.
 */
export function githubLoginAllowed(scan: ShellScan, script: string): boolean {
  if (scanNotFullyRead(scan) || scan.commands.length === 0 || readsEnvironment(scan)) return false;
  if (scan.commands.some(entry => entry.sendsFromOutside)) return false;
  return githubLoginRawRule(scan, script) || githubLoginWordsRule(scan, script);
}

function githubLoginRawRule(scan: ShellScan, script: string): boolean {
  if (REDEFINES_PROGRAM_LOOKUP.test(script) || NAMES_TOKEN_VARIABLE.test(script)) return false;
  const parts = scan.commands.map(entry => ({ entry, parsed: programOf(entry.text) }));
  const allowed = parts.every(({ parsed }) => {
    if (!parsed || parsed.raw !== parsed.program) return false;
    if (parsed.program === 'cd') return true;
    if (parsed.program === 'gh') return ghLoginPart(parsed.args);
    if (parsed.program === 'git') return gitLoginPart(parsed.args);
    return false;
  });
  if (!allowed) return false;
  // bash may build a word, option names included, from these, so such a gh part is read only as bash hands it over.
  const needsGrammar = parts.some(
    ({ entry, parsed }) =>
      parsed?.program === 'gh' &&
      (expandsOutsideQuotes(entry.text) || ghFilterText(wordValue(parsed.args.join(' '))) !== '')
  );
  return !needsGrammar || loginScript(script) !== null;
}

/**
 * Whether `text` has a character bash may expand outside quotes: a brace, a glob (`*`, `?`, `[`), `$`, a backtick
 * or a `~` that starts a word. A backslash-escaped character is literal.
 */
export function expandsOutsideQuotes(text: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (character === '\\') {
      index++;
      continue;
    }
    if (quote === '"') {
      if (character === '"') quote = null;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (/[{}*?[$`]/.test(character)) return true;
    else if (character === '~' && (index === 0 || /[\s=:]/.test(text[index - 1]))) return true;
  }
  return false;
}

/** The programs a login call may run, and what `plainScript` refuses inside double quotes for it. */
const LOGIN_WORDS_PROGRAMS = new Set(['cd', 'gh', 'git']);
/** Inside double quotes only expansions mean anything to bash; glob characters and `~` are literal there. */
const LOGIN_REFUSED_QUOTED_CHARACTER = /[$`]/;

function loginScript(script: string): string[][] | null {
  return plainScript(script, LOGIN_WORDS_PROGRAMS, LOGIN_REFUSED_QUOTED_CHARACTER);
}

/**
 * The login rule over scanned words: the script fits `plainScript`'s grammar (bare program names, no assignment,
 * function, alias, expansion, substitution, here-document or redirect but `2>&1`, `>/dev/null` and `2>/dev/null`),
 * with as many parts as the scan found, and every part is a gh or git login part.
 */
function githubLoginWordsRule(scan: ShellScan, script: string): boolean {
  const commands = loginScript(script);
  if (!commands) return false;
  // The scan lists no part for `cd`, so the two counts are compared without it.
  const parts = commands.filter(([program]) => program !== 'cd');
  if (parts.length === 0 || parts.length !== scan.commands.length) return false;
  return parts.every(([program, ...args]) => (program === 'gh' ? ghLoginPart(args) : gitLoginPart(args)));
}

/**
 * Text filters that may share a read-grant call with gh (`githubReadGrant`): each reads only its standard input,
 * runs no other program and writes only its standard output, given the options `filterPart` admits.
 */
const TEXT_FILTERS = new Set(['grep', 'head', 'tail', 'sort', 'uniq', 'cut', 'tr', 'wc', 'echo', 'jq']);

/** Any spelling of `env` or `_TOKEN`: jq (and gojq, which gh runs) reads the environment through `env` and `$ENV`. */
const READS_ENVIRONMENT = /env|_TOKEN/i;
/** ANSI-C (`$'...'`) and locale (`$"..."`) quoting, which is refused rather than decoded. */
const DOLLAR_QUOTE = /\$['"]/;

/**
 * Whether a gh or jq part of the call can read the environment, and so the token: a jq filter, or a gh `--jq` or
 * `--template` value, or the value of a gh short cluster holding `q` or `t` (`-q`, `-cq`, `-qX`), that names `env`
 * or `_TOKEN` anywhere. Quotes are removed over the part's whole text in one pass, as bash would (`". | "e\nv` is
 * `. | env`); a jq part is matched whole, a gh part from its first such option on. A part is gh or jq when any of its
 * words is, so a wrapper (`command`, `env`, `nice`, ...) or a quoted name (`'gh'`, `g'h'`) does not hide it. Any
 * `$'...'` or `$"..."` word in the call counts as reading it.
 */
export function readsEnvironment(scan: ShellScan): boolean {
  return scan.commands.some(entry => {
    const words = entry.text.trim().split(/\s+/).filter(Boolean);
    if (words.some(word => DOLLAR_QUOTE.test(word))) return true;
    const names = new Set(words.map(word => basename(wordValue(word))));
    const unquoted = wordValue(entry.text);
    if (names.has('jq') && READS_ENVIRONMENT.test(unquoted)) return true;
    return names.has('gh') && READS_ENVIRONMENT.test(ghFilterText(unquoted));
  });
}

/** A gh option whose value is a jq filter or a Go template, at the start of a word of unquoted text. */
const GH_FILTER_START = /(?:^|\s)(?:--jq|--template|-(?!-)\S*?[qt])/;

/** A gh part's unquoted text from its first jq or template option on; empty when it has none. */
function ghFilterText(unquoted: string): string {
  const match = GH_FILTER_START.exec(unquoted);
  return match ? unquoted.slice(match.index) : '';
}

/**
 * The options a filter part may have: short flags alone or clustered, short options with a value (attached or the
 * next word), long flags, and long options with a value (`--name=value` or the next word). `optionalValue` long
 * options may carry `=value`. `operands` says how many other words the part may have; `pattern` options supply the
 * operand a pattern would otherwise be. Any other option refuses the part. The lists hold only options macOS's own
 * tools parse in these forms; one whose value macOS reads only when attached is an `optionalValue`, never `longValued`.
 */
type FilterSpec = {
  flags: string;
  valued?: string;
  long?: readonly string[];
  longValued?: readonly string[];
  optionalValue?: readonly string[];
  numberFlag?: true;
  pattern?: readonly string[];
  operands: (count: number, patternGiven: boolean) => boolean;
};

const NO_OPERANDS = (count: number): boolean => count === 0;

const FILTER_SPECS: Readonly<Record<string, FilterSpec>> = {
  grep: {
    flags: 'iyEFGwxvcnhHoqsIabz',
    valued: 'eABCm',
    long: [
      '--ignore-case',
      '--invert-match',
      '--word-regexp',
      '--line-regexp',
      '--count',
      '--line-number',
      '--only-matching',
      '--quiet',
      '--silent',
      '--no-messages',
      '--extended-regexp',
      '--fixed-strings',
      '--basic-regexp',
      '--no-filename',
      '--with-filename',
      '--text',
      '--byte-offset',
      '--null-data',
      '--color',
      '--colour',
      '--context',
    ],
    longValued: ['--regexp', '--max-count', '--after-context', '--before-context'],
    // macOS grep reads these values only when attached (`--context=2`): a next word is an operand.
    optionalValue: ['--color', '--colour', '--context'],
    pattern: ['-e', '--regexp'],
    // One pattern operand and no file: a file operand would be read instead of standard input.
    operands: (count, patternGiven) => count === (patternGiven ? 0 : 1),
  },
  head: {
    flags: '',
    valued: 'nc',
    longValued: ['--lines', '--bytes'],
    numberFlag: true,
    operands: NO_OPERANDS,
  },
  tail: {
    flags: 'qr',
    valued: 'nc',
    long: ['--quiet', '--silent'],
    longValued: ['--lines', '--bytes'],
    numberFlag: true,
    operands: NO_OPERANDS,
  },
  sort: {
    flags: 'bdfgiMhnRrsuVc',
    valued: 'kt',
    long: [
      '--ignore-leading-blanks',
      '--dictionary-order',
      '--ignore-case',
      '--general-numeric-sort',
      '--ignore-nonprinting',
      '--month-sort',
      '--human-numeric-sort',
      '--numeric-sort',
      '--random-sort',
      '--reverse',
      '--stable',
      '--unique',
      '--version-sort',
      '--check',
    ],
    longValued: ['--key', '--field-separator'],
    operands: NO_OPERANDS,
  },
  uniq: {
    flags: 'cdui',
    valued: 'fs',
    long: ['--count', '--repeated', '--unique', '--ignore-case'],
    longValued: ['--skip-fields', '--skip-chars'],
    // `uniq in out` reads one file and writes the other.
    operands: NO_OPERANDS,
  },
  cut: {
    flags: 'sn',
    valued: 'bcdf',
    operands: NO_OPERANDS,
  },
  tr: { flags: 'cCds', operands: count => count === 1 || count === 2 },
  wc: { flags: 'clmwL', operands: NO_OPERANDS },
};

/**
 * Whether a filter part reads only its standard input and writes only its standard output: echo with any words,
 * jq by `jqFilterPart`, and the rest by `FILTER_SPECS`. Options that read a file (`grep -f`, `jq -f`,
 * `--files0-from`), write one (`sort -o`) or run a program (`sort --compress-program`) are not listed, so they refuse
 * the part.
 */
function filterPart(program: string, args: readonly string[]): boolean {
  if (program === 'echo') return true;
  if (program === 'jq') return jqFilterPart(args);
  const spec = FILTER_SPECS[program];
  return spec !== undefined && filterOptionsAllowed(spec, args);
}

function filterOptionsAllowed(spec: FilterSpec, args: readonly string[]): boolean {
  let operands = 0;
  let patternGiven = false;
  for (let at = 0; at < args.length; at++) {
    const word = args[at] as string;
    if (word === '-' || !word.startsWith('-')) {
      operands++;
      continue;
    }
    if (word === '--') {
      operands += args.length - at - 1;
      break;
    }
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      const name = equals === -1 ? word : word.slice(0, equals);
      if (spec.longValued?.includes(name)) {
        if (equals === -1) {
          if (at + 1 >= args.length) return false;
          at++;
        }
      } else if (!spec.long?.includes(name) || (equals !== -1 && !spec.optionalValue?.includes(name))) {
        return false;
      }
      if (spec.pattern?.includes(name)) patternGiven = true;
      continue;
    }
    if (spec.numberFlag && /^-\d+$/.test(word)) continue;
    for (let letter = 1; letter < word.length; letter++) {
      const flag = word[letter] as string;
      if (spec.flags.includes(flag)) continue;
      if (!spec.valued?.includes(flag)) return false;
      if (spec.pattern?.includes(`-${flag}`)) patternGiven = true;
      // The rest of the word is the value; with none, the next word is.
      if (letter === word.length - 1) {
        if (at + 1 >= args.length) return false;
        at++;
      }
      break;
    }
  }
  return spec.operands(operands, patternGiven);
}

/**
 * Whether a call gets the GitHub read grant (docs/sandbox-network-design.md 4.11): its gh requests go through a
 * socket of its own, its git fetches through a loopback server of its own, and the app attaches the login only to
 * reads of the chat's project repositories. Every process in the call can reach both, so the script itself must fit
 * `readGrantScript`'s grammar, with as many commands as the scan found, and every command be `cd`, a jq filter
 * (`jqFilterPart`), another text filter beside gh and no git (`filterPart`; the only route that runs them beside gh), a gh read from
 * `GH_READ_OPTIONS` naming no repository outside `scope`, a git report, or a git fetch or ls-remote whose remote
 * `remotes` resolves to GitHub repositories in `scope` (`gitGrantPart`). At least one
 * part must be a gh read or a git fetch. The scan must also have read the call in full as a pure read, but for the
 * fetches, which write only the repository's own refs and objects. macOS only, where the profile can allow the socket.
 */
export function githubReadGrant(
  scan: ShellScan,
  script: string,
  scope: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
  remotes?: GitRemoteUrls
): boolean {
  if (platform !== 'darwin' || scope.size === 0 || scanNotFullyRead(scan) || scan.commands.length === 0) return false;
  if (scan.writes.length > 0) return false;
  if (!scan.readOnly && !scan.commands.every(entry => entry.readOnly || gitGrantFetchEntry(entry))) return false;
  // Extra guards; the grammar below already refuses what they match.
  if (REDEFINES_PROGRAM_LOOKUP.test(script) || NAMES_TOKEN_VARIABLE.test(script)) return false;
  if (readsEnvironment(scan)) return false;
  if (/\bGH_(REPO|HOST)\b/.test(script)) return false;
  const commands = readGrantScript(script);
  // The scan lists no part for `cd`, so the two counts are compared without it.
  const scanned = scan.commands.filter(entry => programOf(entry.text)?.program !== 'cd').length;
  if (!commands || commands.filter(([program]) => program !== 'cd').length !== scanned) return false;
  let network = false;
  // The other text filters: beside gh only (jq kept its place beside git).
  const programs = new Set(commands.map(([program]) => program));
  const textFilters = [...programs].some(program => program !== 'jq' && TEXT_FILTERS.has(program as string));
  if (textFilters && (!programs.has('gh') || programs.has('git'))) return false;
  for (const [program, ...args] of commands) {
    if (program === 'cd') continue;
    if (program === 'jq') {
      if (!jqFilterPart(args)) return false;
      continue;
    }
    if (TEXT_FILTERS.has(program as string)) {
      if (!filterPart(program as string, args)) return false;
      continue;
    }
    if (program === 'git') {
      const part = gitGrantPart(args);
      if (part === null || (part === 'fetch' && namedGitRemote(args) === null)) return false;
      continue;
    }
    const named = ghReadRepositories(args);
    if (named === null || !ghLoginPart(args) || !readOnlyGh(args)) return false;
    if (named.some(repository => !scope.has(repository))) return false;
    network = true;
  }
  // The scan's own words for each git fetch, as `remotes` holds them: every URL git will use is a repository in scope.
  for (const entry of scan.commands) {
    if (!gitGrantFetchEntry(entry)) continue;
    const urls = remotes?.get(entry);
    if (!urls || urls.length === 0) return false;
    if (!urls.every(url => scope.has(githubRepoOf(url) ?? ''))) return false;
    network = true;
  }
  return network;
}

/** Whether any part of a read-grant call is a git fetch, which needs the call's loopback git server. */
export function gitGrantFetches(scan: ShellScan): boolean {
  return scan.commands.some(gitGrantFetchEntry);
}

/** A scanned git fetch or ls-remote that names a plain remote name, or none (the upstream's). */
function gitGrantFetchEntry(entry: ShellCommand): boolean {
  const parsed = programOf(entry.text);
  return (
    parsed?.program === 'git' &&
    parsed.raw === 'git' &&
    gitGrantPart(parsed.args) === 'fetch' &&
    namedGitRemote(parsed.args) !== null
  );
}

/** git network commands a read-grant call may run; `clone`, `pull` and `submodule` write more than refs and objects. */
const GIT_GRANT_FETCHES = new Set(['fetch', 'ls-remote']);

/** A git part of a read-grant call: `fetch` for a fetch or ls-remote, `report` for a git report, else null. */
function gitGrantPart(args: readonly string[]): 'fetch' | 'report' | null {
  if (args.some(arg => GIT_REFUSED_OPTION.test(arg))) return null;
  if (readOnlyGit(['git', ...args])) return 'report';
  const sub = leadingSubcommand(args, GIT_LEADING_VALUE_OPTIONS, GIT_LEADING_FLAGS);
  // A `src:dst` refspec can move a local branch, not only the remote's refs.
  if (args.some(arg => arg.includes(':'))) return null;
  return sub !== undefined && GIT_GRANT_FETCHES.has(sub) ? 'fetch' : null;
}

const GRANT_PROGRAMS = new Set(['cd', 'gh', 'git', ...TEXT_FILTERS]);
/** The only redirects a read-grant script may hold, each a whole word. */
const GRANT_REDIRECT = /^(?:2>&1|2>\/dev\/null|>\/dev\/null)(?=[ \t\n;|&]|$)/;
/** Characters that mean something to bash outside quotes and have no place in a read-grant script. */
const GRANT_REFUSED_CHARACTER = /[$`*?[\]{}()!#<>\r~]/;
/** Inside double quotes: expansions, glob characters and `~`, refused as outside quotes. */
const GRANT_REFUSED_QUOTED_CHARACTER = /[$`*?[{~]/;

/**
 * The commands of `script` as bash would hand them their words, or null when the script falls outside this grammar:
 * simple commands of plain words joined only by `&&`, `||`, `;`, `|` or a newline, each starting with `cd`, `gh`,
 * `git` or a text filter (`TEXT_FILTERS`) written bare, with no redirect but `2>&1`, `>/dev/null` and `2>/dev/null`. Words may be single- or
 * double-quoted or backslash-escaped; outside single quotes no expansion, glob, grouping, test, history, comment or
 * here-document character may appear, nor a leading `~` or a backslash-newline.
 */
export function readGrantScript(script: string): string[][] | null {
  return plainScript(script, GRANT_PROGRAMS, GRANT_REFUSED_QUOTED_CHARACTER);
}

/**
 * `readGrantScript`'s grammar with the first word of each command from `programs` and the characters `quotedRefused`
 * refuses inside double quotes. Shared by the read grant and the login route's scanned-words rule.
 */
function plainScript(script: string, programs: ReadonlySet<string>, quotedRefused: RegExp): string[][] | null {
  const commands: string[][] = [];
  let words: { raw: string; value: string }[] = [];
  let raw = '';
  let value = '';
  let inWord = false;
  // After `&&`, `||` or `|` a command must follow.
  let operandDue = false;
  const endWord = (): void => {
    if (inWord) words.push({ raw, value });
    raw = '';
    value = '';
    inWord = false;
  };
  const endCommand = (): boolean => {
    endWord();
    if (words.length === 0) return false;
    const [first] = words;
    if (!first || first.raw !== first.value || !programs.has(first.value)) return false;
    commands.push(words.map(word => word.value));
    words = [];
    operandDue = false;
    return true;
  };
  for (let at = 0; at < script.length; at++) {
    const char = script[at] as string;
    const next = script[at + 1];
    if (char === ' ' || char === '\t') {
      endWord();
    } else if (char === '\n') {
      endWord();
      if (words.length > 0 && !endCommand()) return null;
    } else if (char === ';') {
      if (!endCommand()) return null;
    } else if (char === '|') {
      if (next === '&') return null;
      if (next === '|') at++;
      if (!endCommand()) return null;
      operandDue = true;
    } else if (char === '&') {
      if (next !== '&') return null;
      at++;
      if (!endCommand()) return null;
      operandDue = true;
    } else if (!inWord && GRANT_REDIRECT.test(script.slice(at))) {
      at += (GRANT_REDIRECT.exec(script.slice(at)) as RegExpExecArray)[0].length - 1;
    } else if (char === "'") {
      const end = script.indexOf("'", at + 1);
      if (end === -1) return null;
      raw += script.slice(at, end + 1);
      value += script.slice(at + 1, end);
      inWord = true;
      at = end;
    } else if (char === '"') {
      let end = at + 1;
      for (; end < script.length && script[end] !== '"'; end++) {
        const quoted = script[end] as string;
        if (quotedRefused.test(quoted)) return null;
        if (quoted === '\\') {
          const escaped = script[end + 1];
          if (escaped === undefined || escaped === '\n') return null;
          value += '$`"\\'.includes(escaped) ? escaped : `\\${escaped}`;
          end++;
        } else {
          value += quoted;
        }
      }
      if (end >= script.length) return null;
      raw += script.slice(at, end + 1);
      inWord = true;
      at = end;
    } else if (char === '\\') {
      if (next === undefined || next === '\n') return null;
      raw += `\\${next}`;
      value += next;
      inWord = true;
      at++;
    } else if (GRANT_REFUSED_CHARACTER.test(char)) {
      return null;
    } else {
      raw += char;
      value += char;
      inWord = true;
    }
  }
  endWord();
  if (words.length > 0) return endCommand() ? commands : null;
  return operandDue ? null : commands;
}

/** jq options that take no value, alone or as a short cluster (`-rc`). */
const JQ_SHORT_FLAGS = new Set([...'rcesnjaSMC']);
const JQ_LONG_FLAGS = new Set([
  '--raw-output',
  '--compact-output',
  '--exit-status',
  '--slurp',
  '--null-input',
  '--join-output',
  '--ascii-output',
  '--sort-keys',
  '--monochrome-output',
  '--color-output',
  '--tab',
]);
/** jq options that take values, by how many. */
const JQ_VALUE_OPTIONS: Readonly<Record<string, number>> = { '--arg': 2, '--argjson': 2, '--indent': 1 };

/**
 * Whether a jq part only filters its standard input: every option from the lists above and exactly one other word,
 * the filter, which imports and includes no module, so jq reads no file.
 */
function jqFilterPart(args: readonly string[]): boolean {
  let filters = 0;
  for (let at = 0; at < args.length; at++) {
    const word = args[at] as string;
    const values = JQ_VALUE_OPTIONS[word];
    if (values !== undefined) {
      if (at + values >= args.length) return false;
      at += values;
    } else if (word.startsWith('--')) {
      if (!JQ_LONG_FLAGS.has(word)) return false;
    } else if (word.startsWith('-') && word.length > 1) {
      if (![...word.slice(1)].every(flag => JQ_SHORT_FLAGS.has(flag))) return false;
    } else {
      if (/\b(import|include|modulemeta|get_search_list)\b/.test(word)) return false;
      filters++;
    }
  }
  return filters === 1;
}

/** One gh option: its long name, its one-letter form if any, and whether it takes a value. */
type GhOption = { long: string; short?: string; value?: true };

const GH_OUTPUT: GhOption[] = [
  { long: 'json', value: true },
  { long: 'jq', short: 'q', value: true },
  { long: 'template', short: 't', value: true },
];
const GH_REPO_OPTION: GhOption = { long: 'repo', short: 'R', value: true };
const GH_LIMIT: GhOption = { long: 'limit', short: 'L', value: true };

/**
 * The gh reads whose requests were recorded (gh 2.103) and fitted to the scope (design 4.11), each with the options
 * it may take; any other command or option keeps today's route. `gh api` takes no method or field option, so it
 * sends GET, and exactly one endpoint, a REST path (`ghReadRepositories`); the socket checks each request.
 */
const GH_READ_OPTIONS: Readonly<Record<string, readonly GhOption[]>> = {
  'pr view': [GH_REPO_OPTION, ...GH_OUTPUT, { long: 'comments', short: 'c' }],
  'pr list': [
    GH_REPO_OPTION,
    ...GH_OUTPUT,
    GH_LIMIT,
    { long: 'state', short: 's', value: true },
    { long: 'base', short: 'B', value: true },
    { long: 'head', short: 'H', value: true },
    { long: 'label', short: 'l', value: true },
    { long: 'author', short: 'A', value: true },
    { long: 'assignee', short: 'a', value: true },
    { long: 'search', short: 'S', value: true },
    { long: 'app', value: true },
    { long: 'draft', short: 'd' },
  ],
  'pr diff': [GH_REPO_OPTION, { long: 'color', value: true }, { long: 'name-only' }, { long: 'patch' }],
  'issue view': [GH_REPO_OPTION, ...GH_OUTPUT, { long: 'comments', short: 'c' }],
  'issue list': [
    GH_REPO_OPTION,
    ...GH_OUTPUT,
    GH_LIMIT,
    { long: 'state', short: 's', value: true },
    { long: 'label', short: 'l', value: true },
    { long: 'author', short: 'A', value: true },
    { long: 'assignee', short: 'a', value: true },
    { long: 'mention', value: true },
    { long: 'milestone', short: 'm', value: true },
    { long: 'search', short: 'S', value: true },
    { long: 'app', value: true },
  ],
  'run list': [
    GH_REPO_OPTION,
    ...GH_OUTPUT,
    GH_LIMIT,
    { long: 'workflow', short: 'w', value: true },
    { long: 'branch', short: 'b', value: true },
    { long: 'user', short: 'u', value: true },
    { long: 'event', short: 'e', value: true },
    { long: 'status', short: 's', value: true },
    { long: 'commit', short: 'c', value: true },
    { long: 'created', value: true },
    { long: 'all', short: 'a' },
  ],
  // No `--log` or `--log-failed`: they keep a cache file under the home folder.
  'run view': [
    GH_REPO_OPTION,
    ...GH_OUTPUT,
    { long: 'job', short: 'j', value: true },
    { long: 'attempt', short: 'a', value: true },
    { long: 'verbose', short: 'v' },
    { long: 'exit-status' },
  ],
  'repo view': [...GH_OUTPUT, { long: 'branch', short: 'b', value: true }],
  'release list': [
    GH_REPO_OPTION,
    ...GH_OUTPUT,
    GH_LIMIT,
    { long: 'exclude-drafts' },
    { long: 'exclude-pre-releases' },
    { long: 'order', short: 'O', value: true },
  ],
  'workflow list': [GH_REPO_OPTION, ...GH_OUTPUT, GH_LIMIT, { long: 'all', short: 'a' }],
  api: [
    { long: 'header', short: 'H', value: true },
    { long: 'jq', short: 'q', value: true },
    { long: 'template', short: 't', value: true },
    { long: 'paginate' },
    { long: 'slurp' },
    { long: 'include', short: 'i' },
    { long: 'silent' },
  ],
};

/** A listed gh read as gh parses it: its options by long name (a value, or true for a flag) and its positionals. */
type GhRead = { key: string; options: ReadonlyMap<string, string | true>; positionals: readonly string[] };

/**
 * `args` (after `gh`) parsed as gh does, or null when it is not a listed read with only its listed options: long
 * options by name, also as `--name=value`; short options letter by letter in a cluster, where a value-taking letter
 * takes the rest of the word or the next word. `--`, an unlisted option, a missing value or an option given twice
 * gives null.
 */
export function parseGhRead(args: readonly string[]): GhRead | null {
  const [command, action] = args;
  const key = command === 'api' ? 'api' : `${command} ${action}`;
  const listed = GH_READ_OPTIONS[key];
  if (!listed) return null;
  const options = new Map<string, string | true>();
  const positionals: string[] = [];
  const set = (option: GhOption, value: string | true | undefined): boolean => {
    if (value === undefined || options.has(option.long)) return false;
    options.set(option.long, value);
    return true;
  };
  for (let at = command === 'api' ? 1 : 2; at < args.length; at++) {
    const word = args[at] as string;
    if (word === '--') return null;
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      const name = equals === -1 ? word.slice(2) : word.slice(2, equals);
      const option = listed.find(candidate => candidate.long === name);
      if (!option || (equals !== -1 && !option.value)) return null;
      const value = !option.value ? true : equals !== -1 ? word.slice(equals + 1) : args[++at];
      if (!set(option, value)) return null;
    } else if (word.startsWith('-') && word.length > 1) {
      for (let letter = 1; letter < word.length; letter++) {
        const option = listed.find(candidate => candidate.short === word[letter]);
        if (!option) return null;
        if (!option.value) {
          if (!set(option, true)) return null;
          continue;
        }
        if (!set(option, letter < word.length - 1 ? word.slice(letter + 1) : args[++at])) return null;
        break;
      }
    } else {
      positionals.push(word);
    }
  }
  return { key, options, positionals };
}

/**
 * The repositories a listed gh read names, from one parse (`parseGhRead`): its `--repo`, a github.com URL among its
 * positionals, and for `gh api` its one endpoint, which must be a `repos/{owner}/{repo}` path. Null when the call is
 * not a listed read or names something this cannot read.
 */
export function ghReadRepositories(args: readonly string[]): string[] | null {
  const read = parseGhRead(args);
  if (!read) return null;
  const named: string[] = [];
  const repo = read.options.get('repo');
  if (repo !== undefined) {
    const repository = typeof repo === 'string' ? repositoryOf(repo.replace(/^(https:\/\/)?github\.com\//i, '')) : null;
    if (!repository) return null;
    named.push(repository);
  }
  if (read.key === 'api') {
    const [endpoint, ...more] = read.positionals;
    if (endpoint === undefined || more.length > 0) return null;
    const path = endpoint.replace(/^https:\/\/api\.github\.com/i, '').replace(/^\//, '');
    const [first, owner, name] = path.split(/[/?]/);
    if (first !== 'repos' || owner === undefined || name === undefined) return null;
    if (owner === '{owner}' && name === '{repo}') return named;
    const repository = repositoryOf(`${owner}/${name}`);
    return repository ? [...named, repository] : null;
  }
  if (read.key === 'repo view') {
    const [target, ...more] = read.positionals;
    if (more.length > 0) return null;
    if (target === undefined) return named;
    const repository = repositoryOf(target.replace(/^(https:\/\/)?github\.com\//i, ''));
    return repository ? [...named, repository] : null;
  }
  for (const positional of read.positionals) {
    if (!/^https?:\/\//i.test(positional)) continue;
    const url = /^https:\/\/github\.com\/([^/]+\/[^/?#]+)/i.exec(positional);
    const repository = url ? repositoryOf(url[1] as string) : null;
    if (!repository) return null;
    named.push(repository);
  }
  return named;
}

/** `owner/name` as GitHub spells a repository, in lower case; null for anything else. */
function repositoryOf(text: string): string | null {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(\.git)?$/.exec(text);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

/**
 * Built-in gh commands that talk to GitHub and run no other program. Any other word is refused, which covers
 * `auth`, `alias`, `extension`, `config`, and an alias or extension name.
 */
const GH_LOGIN_COMMANDS = new Set([
  'api',
  'pr',
  'issue',
  'repo',
  'run',
  'release',
  'search',
  'workflow',
  'label',
  'status',
  'gist',
]);

/** A gh part gets the login for a listed command, on github.com, with no `--` (which `gh repo clone` hands to git). */
function ghLoginPart(args: readonly string[]): boolean {
  const sub = leadingSubcommand(args, GH_LEADING_VALUE_OPTIONS, new Set());
  return sub !== undefined && GH_LOGIN_COMMANDS.has(sub) && !args.includes('--') && !namesOtherGhHost(args);
}

/** git network commands; `submodule` only with the second word in `GIT_SUBMODULE_LOGIN_COMMANDS`. */
const GIT_LOGIN_COMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote', 'remote', 'submodule']);
const GIT_SUBMODULE_LOGIN_COMMANDS = new Set(['update', 'init', 'sync']);

/** git options that set config, point git elsewhere or name a program to run; any of them keeps the part off. */
const GIT_REFUSED_OPTION =
  /^(-c|--config|--config-env|--exec-path|--git-dir|--work-tree|--template|--exec|-x|--upload-pack|--receive-pack|--extcmd)(=|$)|^-c./;

function gitLoginPart(args: readonly string[]): boolean {
  if (args.some(arg => GIT_REFUSED_OPTION.test(arg))) return false;
  const at = leadingSubcommandIndex(args, GIT_LEADING_VALUE_OPTIONS, GIT_LEADING_FLAGS);
  const sub = at === undefined ? undefined : args[at];
  if (at === undefined || sub === undefined || !GIT_LOGIN_COMMANDS.has(sub)) return false;
  // `clone -u` is `--upload-pack`.
  const rest = args.slice(at + 1);
  if (sub === 'clone' && rest.includes('-u')) return false;
  if (sub !== 'submodule') return true;
  const action = rest.find(word => !word.startsWith('-'));
  return action !== undefined && GIT_SUBMODULE_LOGIN_COMMANDS.has(action);
}

/** The only options a login part may have before its subcommand; any other leading dash word refuses the part. */
const GH_LEADING_VALUE_OPTIONS = new Set(['-R', '--repo']);
const GIT_LEADING_VALUE_OPTIONS = new Set(['-C']);
const GIT_LEADING_FLAGS = new Set(['--no-pager', '--no-optional-locks']);

/** Where the subcommand is when only the listed options come before it, else undefined. */
function leadingSubcommandIndex(
  args: readonly string[],
  valued: ReadonlySet<string>,
  flags: ReadonlySet<string>
): number | undefined {
  for (let at = 0; at < args.length; at++) {
    const word = args[at] as string;
    if (!word.startsWith('-')) return at;
    if (valued.has(word)) at++;
    else if (!flags.has(word)) return undefined;
  }
  return undefined;
}

function leadingSubcommand(
  args: readonly string[],
  valued: ReadonlySet<string>,
  flags: ReadonlySet<string>
): string | undefined {
  const at = leadingSubcommandIndex(args, valued, flags);
  return at === undefined ? undefined : args[at];
}

/** A token variable by name (`$GH_TOKEN`, `${GITHUB_TOKEN}`, `printenv GH_TOKEN`), or jq's `$ENV` or `env` (gh --jq). */
const NAMES_TOKEN_VARIABLE = /\b(GH|GITHUB|GH_ENTERPRISE|GITHUB_ENTERPRISE)_TOKEN\b|\$ENV\b|\benv\b/;

function namesOtherGhHost(args: readonly string[]): boolean {
  return args.some((arg, index) => {
    const host = arg === '--hostname' ? args[index + 1] : arg.startsWith('--hostname=') ? arg.slice(11) : undefined;
    return host !== undefined && host.toLowerCase() !== 'github.com';
  });
}

/** Whether a part runs `gh auth`, which signs in, out or switches account: the app's cached login is then stale. */
export function namesGhAuth(scan: ShellScan): boolean {
  return scan.commands.some(entry => {
    const parsed = programOf(entry.text);
    return parsed?.program === 'gh' && subcommandOf('gh', parsed.args) === 'auth';
  });
}

/**
 * Why a proxyable call keeps today's outside route for now: inside the sandbox it would only fail and fall back,
 * running twice. `gh-credentials`: gh is signed in through the keychain, which the full profile cannot read, so a
 * call that needs the GitHub login waits until the app can hand it `GH_TOKEN`; `gh auth` always does, since it
 * manages the keychain login itself. `store-outside-roots`: a package install writes to a store the profile does
 * not let it. `store-unsafe` and `global-install`: an npm-family install that cannot run inside (sandboxInstalls.ts
 * `installDecision`). `install-deferred`: every npm-family install while `installsRunInside` is off. `gh-call-shape`:
 * the call's shape is not one that gets the login (`githubLoginAllowed`), and the app does not know the login to be
 * missing; `gh-credentials` then means that no login could be read. Append-only: the approval log records these.
 */
export type ProxyDeferral = 'gh-credentials' | 'gh-call-shape' | 'store-outside-roots' | InstallDeferral;

/**
 * Package managers' subcommands that fill a store or install target outside the project: `''` is the bare command
 * (`yarn` installs), and a two-word entry is a nested one (`uv pip install`, `go mod download`). `cargo build` and
 * its kin fetch whatever the registry cache lacks, which cannot be told in advance, so they count.
 */
const STORE_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['pnpm', new Set(['install', 'i', 'add', 'ci', 'install-test', 'it', 'dlx'])],
  ['npm', new Set(['install', 'i', 'add', 'ci', 'install-test', 'it', 'exec', 'pack'])],
  ['yarn', new Set(['', 'install', 'add', 'dlx'])],
  ['bun', new Set(['install', 'i', 'add', 'x'])],
  ['pip', new Set(['install', 'download', 'wheel'])],
  ['pipx', new Set(['install', 'run', 'inject', 'upgrade', 'upgrade-all', 'reinstall', 'reinstall-all'])],
  [
    'uv',
    new Set(['add', 'sync', 'lock', 'run', 'pip install', 'pip sync', 'tool install', 'tool run', 'tool upgrade']),
  ],
  ['poetry', new Set(['install', 'add', 'update', 'lock', 'sync'])],
  [
    'cargo',
    new Set([
      'fetch',
      'install',
      'build',
      'run',
      'test',
      'check',
      'clippy',
      'doc',
      'add',
      'update',
      'vendor',
      'generate-lockfile',
    ]),
  ],
  ['go', new Set(['get', 'install', 'build', 'run', 'test', 'mod download', 'mod tidy', 'mod vendor'])],
]);
/** Programs that are a store-filling subcommand of another on their own. */
const STORE_PROGRAMS: ReadonlyMap<string, string> = new Map([
  ['npx', 'npm'],
  ['pnpx', 'pnpm'],
  ['bunx', 'bun'],
  ['pip3', 'pip'],
  ['uvx', 'uv'],
]);
const STORE_ALIASES_ARE_WHOLE = new Set(['npx', 'pnpx', 'bunx', 'uvx']);

/**
 * Every place `manager` writes outside the project, from its own variables, else its macOS default. `undefined`
 * marks a place that cannot be known here (pip outside a virtualenv installs wherever its Python lives).
 */
export function packageStorePaths(
  manager: string,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir()
): (string | undefined)[] {
  const caches = join(home, 'Library', 'Caches');
  switch (manager) {
    case 'pnpm':
      return [env.npm_config_store_dir ?? join(env.PNPM_HOME ?? join(home, 'Library', 'pnpm'), 'store')];
    case 'yarn':
      return [env.YARN_CACHE_FOLDER ?? join(caches, 'Yarn')];
    case 'bun':
      return [env.BUN_INSTALL_CACHE_DIR ?? join(env.BUN_INSTALL ?? join(home, '.bun'), 'install', 'cache')];
    case 'pip':
      return [env.PIP_CACHE_DIR ?? join(caches, 'pip'), env.VIRTUAL_ENV];
    case 'pipx': {
      const local = join(home, '.local');
      return [env.PIPX_HOME ?? join(local, 'pipx'), env.PIPX_BIN_DIR ?? join(local, 'bin')];
    }
    case 'uv':
      return [env.UV_CACHE_DIR ?? join(home, '.cache', 'uv')];
    case 'poetry':
      return [env.POETRY_CACHE_DIR ?? join(caches, 'pypoetry')];
    case 'cargo':
      return [env.CARGO_HOME ?? join(home, '.cargo')];
    case 'go': {
      const gopath = env.GOPATH ?? join(home, 'go');
      return [env.GOMODCACHE ?? join(gopath, 'pkg', 'mod'), env.GOBIN ?? join(gopath, 'bin')];
    }
    default:
      return [env.npm_config_cache ?? join(home, '.npm')];
  }
}

/** `python -m pip ...` is pip. */
function unwrapPythonModule(program: string, args: readonly string[]): { program: string; args: readonly string[] } {
  if (/^python(\d+(\.\d+)?)?$/.test(program) && args[0] === '-m' && args[1] === 'pip') {
    return { program: args[1], args: args.slice(2) };
  }
  return { program, args };
}

function storeManager(rawProgram: string, rawArgs: readonly string[]): string | null {
  const { program: unwrapped, args } = unwrapPythonModule(rawProgram, rawArgs);
  const alias = STORE_PROGRAMS.get(unwrapped);
  if (alias && STORE_ALIASES_ARE_WHOLE.has(unwrapped)) return alias;
  const program = alias ?? unwrapped;
  const subcommands = STORE_SUBCOMMANDS.get(program);
  if (!subcommands) return null;
  const first = subcommandOf(program, args) ?? '';
  const second = first ? subcommandOf(program, args.slice(args.indexOf(first) + 1)) : undefined;
  return subcommands.has(first) || (second !== undefined && subcommands.has(`${first} ${second}`)) ? program : null;
}

function pipTargetInstall(rawProgram: string, rawArgs: readonly string[]): boolean {
  const { program, args } = unwrapPythonModule(rawProgram, rawArgs);
  return (
    /^pip(?:3(?:\.\d+)?)?$/.test(program) &&
    subcommandOf('pip', args) === 'install' &&
    args.some((arg, index) =>
      arg.startsWith('--target=')
        ? arg.length > '--target='.length
        : (arg === '--target' || arg === '-t') && !!args[index + 1] && !args[index + 1].startsWith('-')
    )
  );
}

export function hasPipTargetInstall(scan: ShellScan): boolean {
  return routingCommands(scan).some(entry => {
    const part = programOf(entry.text);
    return part !== null && pipTargetInstall(part.program, part.args);
  });
}

export function hasNpmPack(scan: ShellScan): boolean {
  return routingCommands(scan).some(entry => commandNetworkReason(entry.text) === 'npm pack');
}

/** Managers whose installs and one-off runs may run inside (design 4.10). */
const NPM_FAMILY = new Set(['npm', 'pnpm']);

/**
 * The npm-family install and one-off run parts of a call (`npx`, `pnpm dlx` and the rest), for `installDecision`. The
 * manager is read from the part's normalised text; its `args` from its full words, since normalising drops the
 * options before the subcommand (`npm --prefix /x install`).
 */
export function npmFamilyParts(scan: ShellScan): NpmFamilyPart[] {
  return routingCommands(scan).flatMap(entry => {
    const part = programOf(entry.text);
    const manager = part ? storeManager(part.program, part.args) : null;
    if (!part || !manager || !NPM_FAMILY.has(manager)) return [];
    // As bash hands them to the manager: `"--prefix=/x"`, `-"g"` and `--"prefix"=/x` are plain options.
    const args = (programOf(entry.words)?.args ?? part.args).map(word => wordValue(word));
    return [{ manager: manager as NpmFamilyPart['manager'], args }];
  });
}

/** Settings files a manager reads its folders from; a call that writes one changes what its install does. */
const MANAGER_SETTINGS_FILES = new Set(['.npmrc', 'pnpm-workspace.yaml']);
const SETTINGS_SUBCOMMANDS = new Set(['set', 'delete', 'rm', 'edit']);

/** The folder each `-C`/`--dir` option of a pnpm part names: `-C x`, `-Cx`, `--dir x` or `--dir=x`. */
function pnpmDirectoryTargets(args: readonly string[]): string[] {
  return args.flatMap((arg, at) => {
    if (arg === '-C' || arg === '--dir') return [args[at + 1] ?? ''];
    if (arg.startsWith('--dir=')) return [arg.slice('--dir='.length)];
    if (/^-C./.test(arg)) return [arg.slice(2)];
    return [];
  });
}

/**
 * What `installDecision` needs from the rest of the call (sandboxInstalls.ts `InstallCallFacts`). `outsideRoots`
 * reads only pnpm's `-C`/`--dir`, resolved from `startDirectory`; a target it cannot read (a variable, a
 * substitution) counts as outside. A `cd` is not read: the profile still bounds such an install, so a miss costs a
 * wasted first run, never a grant.
 */
export function installCallFacts(
  scan: ShellScan,
  startDirectory: string,
  roots: readonly string[],
  temp: readonly string[] = [tmpdir(), '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']
): InstallCallFacts {
  const parts = scan.commands.map(entry => programOf(entry.text));
  const settingsCommand = parts.some(
    part =>
      part !== null &&
      NPM_FAMILY.has(part.program) &&
      (part.args[0] === 'set' || (part.args[0] === 'config' && SETTINGS_SUBCOMMANDS.has(part.args[1] ?? '')))
  );
  const written = [...scan.writes, ...(scan.writtenPlaces ?? [])];
  const settingsWrite = settingsCommand || written.some(path => MANAGER_SETTINGS_FILES.has(basename(path)));
  const allowed = [...roots, ...temp].flatMap(placeSpellings);
  const outsideRoots = npmFamilyParts(scan)
    .filter(part => part.manager === 'pnpm')
    .flatMap(part => pnpmDirectoryTargets(part.args))
    .some(target => {
      if (!target || /[$`]/.test(target)) return true;
      const resolved = resolve(startDirectory, target.replace(/^~(?=\/|$)/, homedir()));
      return !placeSpellings(resolved).some(place => allowed.some(root => isWithin(root, place)));
    });
  return { settingsWrite, outsideRoots };
}

/**
 * The reason a call `networkNeed` finds proxyable stays outside for now, or null. Errs towards deferring: a store
 * path it cannot see inside the roots (a store set only in a shell profile, a project `.npmrc`) counts as outside.
 * With `installs` (sandboxInstalls.ts `installDecision` for this call), npm-family parts follow that decision
 * instead; without it they defer as every other manager does.
 */
export function proxyDeferral(
  scan: ShellScan,
  roots: readonly string[],
  options: {
    github: boolean;
    /** `githubLoginAllowed` refused the call's shape, and the login is not known to be missing. */
    githubShapeRefused?: boolean;
    installs?: InstallDecision | null;
    pipTarget?: boolean;
  } = { github: false },
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  remotes?: GitRemoteUrls
): ProxyDeferral | null {
  const commands = routingCommands(scan);
  const parts = commands.map(entry => programOf(entry.text)).filter(part => part !== null);
  if (namesGhAuth({ ...scan, commands })) return 'gh-credentials';
  if (!options.github && githubLoginUse(scan, remotes) === 'required') {
    return options.githubShapeRefused ? 'gh-call-shape' : 'gh-credentials';
  }
  for (const { program, args } of parts) {
    if (options.pipTarget && pipTargetInstall(program, args)) continue;
    const manager = storeManager(program, args);
    if (!manager) continue;
    if (NPM_FAMILY.has(manager) && options.installs) {
      if (options.installs.kind === 'deferred') return options.installs.reason;
      continue;
    }
    const stores = packageStorePaths(manager, env, home);
    const inside = (store: string | undefined) => store !== undefined && roots.some(root => isWithin(root, store));
    if (!stores.every(inside)) return 'store-outside-roots';
  }
  return null;
}

/** What the routing order of design 4.6 decides for a call that is not nesting and does not sign. */
export type NetworkRouting = 'outside' | 'proxy' | 'sandbox';

/**
 * Steps 3 to 6 of the routing order. A proxyable call gets the full profile with the proxy only when the
 * `sandboxNetwork` preference is on AND the proxy is available; otherwise it routes outside as it always has.
 */
export function proxyRouting(
  need: NetworkNeed,
  gate: { preference: boolean; proxyAvailable: boolean }
): NetworkRouting {
  if (need === 'none') return 'sandbox';
  if (need === 'proxyable' && gate.preference && gate.proxyAvailable) return 'proxy';
  return 'outside';
}

/**
 * The nesting program when EVERY sub-command of `scan` is one (or a `cd` beside them), else null. A part the scan
 * could not read never matches, so such a call keeps the guard.
 */
export function nestingReason(scan: ShellScan): string | null {
  let found: string | null = null;
  for (const entry of scan.commands) {
    const parsed = programOf(entry.text);
    if (!parsed) return null;
    if (NESTING_COMPANIONS.has(parsed.program)) continue;
    const subcommands = NESTING_SUBCOMMANDS.get(parsed.program);
    const sub = subcommands ? subcommandOf(parsed.program, parsed.args) : undefined;
    const nests = subcommands ? sub !== undefined && subcommands.has(sub) : NESTING_PROGRAMS.has(parsed.program);
    if (!nests) return null;
    found ??= parsed.program;
  }
  return found;
}

/** The `nix` subcommands that run a program with the Nix daemon's help, and so are the calls that get its socket. */
const NIX_DAEMON_SUBCOMMANDS: ReadonlySet<string> = new Set(['shell', 'develop', 'run']);

/**
 * Whether the whole call is one `nix shell`, `nix develop` or `nix run`, read from the scan's parts (never the raw
 * text, which a comment or a quoted word could imitate). Only such a call is given the daemon socket and Nix cache
 * folder (sandbox.ts `buildProfile`); a pipeline, list or substitution beside it, or a call the scan could not read
 * in full, runs in the full sandbox without them.
 */
export function nixDaemonCall(scan: ShellScan): boolean {
  if (scanNotFullyRead(scan) || scan.commands.length !== 1) return false;
  const parsed = programOf(scan.commands[0]?.text ?? '');
  if (parsed?.program !== 'nix') return false;
  const sub = subcommandOf('nix', parsed.args);
  return sub !== undefined && NIX_DAEMON_SUBCOMMANDS.has(sub);
}

/** The program a simple command runs and the words after it, past wrappers and `VAR=` assignments. */
export function programOf(text: string): { program: string; raw: string; args: string[] } | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  let at = 0;
  let wrapped = false;
  while (at < words.length) {
    const word = words[at] as string;
    if (WRAPPERS.has(word)) {
      wrapped = true;
    } else if (wrapped && word.startsWith('-')) {
      if (WRAPPER_VALUE_FLAGS.has(word)) at++;
    } else if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      break;
    }
    at++;
  }
  const raw = words[at];
  return raw ? { program: basename(raw), raw, args: words.slice(at + 1) } : null;
}

/**
 * The first word after `args`' leading options, skipping the value of each option `program` reads one for. Words are
 * read as bash hands them over, so `pnpm "--silent" install` is an install.
 */
export function subcommandOf(program: string, args: readonly string[]): string | undefined {
  const valued = VALUE_OPTIONS.get(program);
  for (let at = 0; at < args.length; at++) {
    const word = wordValue(args[at] as string);
    if (!word.startsWith('-')) return word;
    if (valued?.has(word)) at++;
  }
  return undefined;
}

export function commandNetworkReason(text: string): string | null {
  const parsed = programOf(text);
  if (!parsed) return null;
  const { program, args } = unwrapPythonModule(parsed.program, parsed.args);
  if (NETWORK_PROGRAMS.has(program)) return program;
  const subcommands = NETWORK_SUBCOMMANDS.get(program);
  if (!subcommands) return null;
  const sub = subcommandOf(program, args);
  if (sub === undefined) return BARE_INSTALLS.has(program) ? program : null;
  if (program === 'npm' && sub === 'pack') {
    const packages = args.slice(args.indexOf(sub) + 1);
    return packages.some(arg => /^(?:@[\w.-]+\/)?[\w][\w.-]*(?:@[^\s]+)?$/.test(wordValue(arg))) ? 'npm pack' : null;
  }
  return subcommands.has(sub) ? `${program} ${sub}` : null;
}

/**
 * Whether git is among the parts the scan could not read. The sandbox bounds where a command writes, but
 * git's damage lands inside the folder it may write (`reset --hard`, `clean -fdx`), so that still asks.
 */
export function gitUnread(scan: ShellScan): boolean {
  // An unread the scan pins on no part could be in any of them.
  const unattributed =
    scan.unreadScript === true || (scan.unread === true && !scan.commands.some(entry => entry.unread));
  return scan.commands.some(
    entry => (unattributed || entry.unread === true) && programOf(entry.text)?.program === 'git'
  );
}

/** Whether the sandbox machinery (Seatbelt on macOS, bubblewrap on Linux) can wrap a command started in `cwd`: this machine has it and the folder is not WSL. */
export function guardOffered(cwd: string): boolean {
  return sandboxAvailable() && wslLocation(cwd) === null;
}

/**
 * Which OS profile a call runs under: `full` (the sandbox), `guard` (only the protected-locations deny, sandbox.ts
 * `protectedOnlyCommand`) or `none`. Decided at approval and read at the run, so the two cannot disagree.
 */
export type SandboxPlan = 'full' | 'guard' | 'guard-engine' | 'none';

export function sandboxPlanFor(options: {
  /** The full sandbox is on for this call. */
  offered: boolean;
  guardable: boolean;
  /** An `unsandboxed: true` that raised its card, or a call the user approved on a protected-location card. */
  leaves: boolean;
  /** Routed outside the full sandbox because it needs the network (or signs). */
  routedOut: boolean;
  nesting: boolean;
  /** Every part is an agent CLI and the scan read all of it (`agentCliOnly`): its guard keeps the CLI's own state writable. */
  engineOnly?: boolean;
}): SandboxPlan {
  if (options.leaves || options.nesting) return 'none';
  if (options.offered && !options.routedOut) return 'full';
  if (!options.guardable) return 'none';
  return options.engineOnly ? 'guard-engine' : 'guard';
}

/** Agent CLIs that keep session files in the Claude config folder; matched as `programOf` resolves a program. */
const AGENT_CLI_PROGRAMS: ReadonlySet<string> = new Set(['claude', 'codex']);

/** Words that may precede the program without changing which program runs. */
const ENGINE_PREFIX_WORDS: ReadonlySet<string> = new Set(['command', 'exec', 'time', 'nohup']);

/**
 * A script that could change what a bare `claude` or `codex` runs or how it behaves: any variable assignment
 * (it can load code into the process, as `NODE_OPTIONS` or `DYLD_INSERT_LIBRARIES` do, or move its config or
 * home folder or its search path), a function or an alias.
 */
const REDEFINES_PROGRAM_LOOKUP =
  /(^|[\s;&|(`{])([A-Za-z_][A-Za-z0-9_]*\+?=|alias\s|function\s|unalias\s)|\b[A-Za-z_][\w-]*\s*\(\)/;

/** The program word of one part exactly as written, past `command`, `exec`, `time` and `nohup` written bare; an assignment before it gives none. */
function writtenProgram(text: string): string | undefined {
  const words = text.trim().split(/\s+/).filter(Boolean);
  for (const word of words) {
    if (ENGINE_PREFIX_WORDS.has(word)) continue;
    return /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word) ? undefined : word;
  }
  return undefined;
}

/**
 * Whether every part of `scan` runs a bare `claude` or `codex` and the scan read all of it. The word must be
 * written exactly so (no path, quoting or expansion) and the script must hold no assignment, function or alias,
 * so the name can only reach the installed CLI run as it is; anything else, or anything unread, is false.
 */
export function agentCliOnly(scan: ShellScan, script: string): boolean {
  if (scan.unread === true || scan.unreadScript === true || scan.unreadCode === true) return false;
  if (scan.commands.length === 0) return false;
  if (REDEFINES_PROGRAM_LOOKUP.test(script)) return false;
  return scan.commands.every(entry => {
    if (entry.unread || entry.opaque) return false;
    const word = writtenProgram(entry.text);
    return word !== undefined && AGENT_CLI_PROGRAMS.has(word);
  });
}

/**
 * Whether a call run under `plan` is contained whatever it runs: a sandbox profile limits what it can write. `full`
 * and `guard` count where the profile denies every protected place in the shell check's table by name (Seatbelt); on
 * Linux they do not, because bubblewrap cannot cover a place that is missing at launch. A call that may write through
 * what the scan did not read (shellScan.ts `scanWritesUnread`) asks in every mode when this is false (shellTools.ts
 * `unread-write`).
 */
export function containsUnreadWrites(plan: SandboxPlan): boolean {
  switch (plan) {
    case 'full':
    case 'guard':
      return !protectedPlacesCreatable();
    // Left out on purpose: it leaves the agent CLIs' memory and config writable and is chosen only for a fully read
    // call (`agentCliOnly`); were an unread call ever given it, this keeps that call asking.
    case 'guard-engine':
    case 'none':
      return false;
  }
}

/**
 * Whether a call run under `plan` is limited in what a program it runs can reach: only `full` holds it to the project
 * folders without the network and the user's logins. Unlike `containsUnreadWrites`, `guard` does not count: it
 * refuses writes to protected places, not network use. A call that runs code this session set up asks outside it
 * (shellTools.ts `session-code-outside`).
 */
export function containsSessionCode(plan: SandboxPlan): boolean {
  return plan === 'full';
}

/** True when this session's commands may run under the sandbox at all: the setting is on and this machine has it. */
export function sandboxOffered(context: Pick<ToolContext, 'shellSandbox'>, cwd: string): boolean {
  return context.shellSandbox === true && sandboxAvailable() && wslLocation(cwd) === null;
}

/** The input flag a model sets to request a command run outside the sandbox. */
export const UNSANDBOXED_INPUT = 'unsandboxed';
export const UNSANDBOXED_REASON_INPUT = 'unsandboxed_reason';

export function requestsUnsandboxed(input: Record<string, unknown>): boolean {
  return input[UNSANDBOXED_INPUT] === true;
}

/** Schema properties shared by bash_execute and bash_background. */
export const UNSANDBOXED_PROPERTIES = {
  [UNSANDBOXED_INPUT]: {
    type: 'boolean',
    description:
      'Only when the sandbox, or the protected-locations profile, blocked a command the task needs: run it ' +
      "outside them. Desktop applies the user's approval settings. Never set it on a first try.",
  },
  [UNSANDBOXED_REASON_INPUT]: {
    type: 'string',
    description: 'With `unsandboxed`: what was blocked and why the command needs it, shown to the user.',
  },
} as const;

export const SANDBOX_DESCRIPTION =
  'When the user has turned on the sandbox, a command that does not plainly need the network runs in a ' +
  'sandbox: it can write only inside the shared folders, their git folders and the temp folder, ' +
  'reach nothing beyond this computer (on Linux, not even servers on this computer), read no credential folders, and not open apps. Such a command ' +
  'is approved more readily. When a sandboxed command fails, its result lists what the sandbox denied, if ' +
  'anything. Only if one of those denials, or a blocked write to a protected location, is something the task ' +
  'needs, call again with `unsandboxed: true` and an `unsandboxed_reason`. A failure ' +
  'with no such denial has another cause, which running outside the sandbox does not fix. For bash_execute, ' +
  '`unsandboxed: true` is honored only after a sandboxed run of the same command in the same folder, in this ' +
  'chat, failed with a denial; otherwise the command runs in the sandbox, with no ask.';

/** Added to the result of a `bash_execute` call that set `unsandboxed: true` but ran in the sandbox (see shellTools.ts). */
export const RAN_SANDBOXED_FIRST_NOTE =
  'Ran in the sandbox: `unsandboxed: true` is honored only after a sandboxed run of this same command, in this ' +
  'folder, failed with a sandbox denial.';

/** The note a failed sandboxed run carries when Desktop could not observe the sandbox's denials for it. */
export const UNKNOWN_DENIALS_NOTE =
  'Desktop could not observe whether the sandbox denied anything in this run, so the sandbox may or may not ' +
  'be why it failed. If it is, you may call again with `unsandboxed: true`.';

/** What the note adds by how the sandboxed run ended; nothing after exit 0. */
export function ranSandboxedFirstNote(outcome: {
  exitCode: number | null;
  denied: boolean;
  /** Desktop could not observe the run's denials. */
  unknown?: boolean;
}): string {
  if (outcome.exitCode === 0) return RAN_SANDBOXED_FIRST_NOTE;
  if (outcome.unknown) {
    return `${RAN_SANDBOXED_FIRST_NOTE} Desktop could not observe its denials, so the sandbox result is unknown; you may call again with \`unsandboxed: true\` if the sandbox is the cause.`;
  }
  return outcome.denied
    ? `${RAN_SANDBOXED_FIRST_NOTE} It failed with a sandbox denial, so you may now call again with \`unsandboxed: true\`.`
    : `${RAN_SANDBOXED_FIRST_NOTE} It failed with no sandbox denial; running outside the sandbox will not fix it.`;
}

/**
 * `callId` tells apart two identical commands approved in one batch, whose runs go concurrently; without it
 * (outside the chat loop) the command text is the key.
 */
export type PlanKey = { sessionId?: string; callId?: string; tool: string; cwd: string; command: string };

const MAX_PLANS = 256;
const plans = new Map<string, SandboxPlan>();
const proxyRoutes = new Map<string, ProxyRoute>();
const nixDaemonCalls = new Set<string>();
const contentWrites = new Map<string, readonly ContentWrite[]>();

function planKey({ sessionId, callId, tool, cwd, command }: PlanKey): string {
  return [sessionId ?? '', callId ?? '', tool, cwd, command].join('\x00');
}

/** Records approval's routing for the run that follows; the run reads it with `takeSandboxPlan`. */
export function rememberSandboxPlan(key: PlanKey, plan: SandboxPlan): void {
  const id = planKey(key);
  // A new plan replaces any proxy route an earlier approval of the same call left; rememberProxyRoute follows it.
  proxyRoutes.delete(id);
  nixDaemonCalls.delete(id);
  contentWrites.delete(id);
  plans.delete(id);
  plans.set(id, plan);
  if (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value as string);
}

/**
 * The profile the approved call runs under, as its approval recorded it (shellApproval records one for every call;
 * the record is read once). A call with no record was never approved in this run of the app, or its record was
 * already used or dropped, so it is not run.
 */
export function takeSandboxPlan(key: PlanKey): SandboxPlan {
  const id = planKey(key);
  const planned = plans.get(id);
  plans.delete(id);
  if (planned === undefined) {
    throw new Error(
      'This command has no approval on record for this run, so it was not run. Call the tool again to have it approved.'
    );
  }
  return planned;
}

/**
 * What approval decided for a proxied run: `github` when the run gets the GitHub login (`githubLoginUse`); `read`
 * when it gets the read grant instead (`githubReadGrant`); `install`
 * for an npm-family install (design 4.10): the pnpm stores it may write, whether it has a pnpm part, and whether the
 * call runs session code.
 */
export type ProxyRoute = {
  github: boolean;
  pipTarget?: boolean;
  sandboxOnly?: boolean;
  /** The GitHub read grant (design 4.11). */
  read?: true;
  /** A read-grant call with a git fetch, which also gets the loopback git server. */
  readGit?: true;
  install?: { stores: string[]; pnpm: boolean; sessionCode: boolean };
};

/**
 * Marks an approved call whose network parts are all proxyable, approved while the `sandboxNetwork` preference was
 * on: its run first tries the full profile with the proxy, and falls back to the plan approval recorded.
 */
export function rememberProxyRoute(key: PlanKey, route: ProxyRoute = { github: false }): void {
  const id = planKey(key);
  proxyRoutes.delete(id);
  proxyRoutes.set(id, route);
  if (proxyRoutes.size > MAX_PLANS) proxyRoutes.delete(proxyRoutes.keys().next().value as string);
}

/**
 * Marks an approved call that `nixDaemonCall` found, so its full-profile run is given the Nix daemon socket. Set
 * after `rememberSandboxPlan` (which clears it), only when the plan is `full`.
 */
export function rememberNixDaemonCall(key: PlanKey): void {
  const id = planKey(key);
  nixDaemonCalls.delete(id);
  nixDaemonCalls.add(id);
  if (nixDaemonCalls.size > MAX_PLANS) nixDaemonCalls.delete(nixDaemonCalls.values().next().value as string);
}

/** Whether the run of this call gets the Nix daemon socket; read once, like `takeSandboxPlan`. */
export function takeNixDaemonCall(key: PlanKey): boolean {
  return nixDaemonCalls.delete(planKey(key));
}

/** A file or folder that the contents of a session script write; `plain` as in `recordSessionWrite`. */
export type ContentWrite = { path: string; kind: 'file' | 'tree' | 'restored'; plain: boolean };

/**
 * Holds what the contents of the scripts a call runs write, until the call runs: a call that is declined writes
 * nothing. Set after `rememberSandboxPlan` (which clears it).
 */
export function rememberContentWrites(key: PlanKey, writes: readonly ContentWrite[]): void {
  const id = planKey(key);
  contentWrites.delete(id);
  if (writes.length === 0) return;
  contentWrites.set(id, writes);
  if (contentWrites.size > MAX_PLANS) contentWrites.delete(contentWrites.keys().next().value as string);
}

/** What the contents this call runs write; read once, like `takeSandboxPlan`. */
export function takeContentWrites(key: PlanKey): readonly ContentWrite[] {
  const id = planKey(key);
  const writes = contentWrites.get(id) ?? [];
  contentWrites.delete(id);
  return writes;
}

/** The proxy route the run of this call may try, or null; read once, like `takeSandboxPlan`. */
export function takeProxyRoute(key: PlanKey): ProxyRoute | null {
  const id = planKey(key);
  const route = proxyRoutes.get(id) ?? null;
  proxyRoutes.delete(id);
  return route;
}

/** Output that may be the sandbox: the whole test when the run's denials are unknown, else a reason to wait for them. */
const SANDBOX_SIGNS =
  /Operation not permitted|Could not resolve host|ENOTFOUND|EAI_AGAIN|getaddrinfo|nodename nor servname|Name or service not known|Temporary failure in name resolution|Read-only file system|sandbox/i;

/** Home-relative folders where tools keep their own state and caches; a denied write there does not stop a command. */
const HARMLESS_WRITE_FOLDERS = ['.local/state/', '.cache/turbo'];

const MAX_LISTED = 8;

export function isHarmlessDenial(denial: SandboxDenial, home: string = homedir()): boolean {
  if (!denial.operation.startsWith('file-write')) return false;
  // The trailing slash also counts a denial on the folder itself, such as `mkdir -p` creating it.
  return HARMLESS_WRITE_FOLDERS.some(folder => `${denial.target}/`.startsWith(`${home}/${folder}`));
}

function listDenials(denials: readonly SandboxDenial[]): string {
  const lines = denials
    .slice(0, MAX_LISTED)
    .map(({ operation, target }) => `- ${operation}${target ? ` ${target}` : ''}`);
  if (denials.length > MAX_LISTED) lines.push(`- and ${denials.length - MAX_LISTED} more`);
  return lines.join('\n');
}

/** `target` with the home folder written as `~`, so a note or log line names no user. */
export function withTilde(target: string, home: string = homedir()): string {
  return target === home || target.startsWith(`${home}/`) ? `~${target.slice(home.length)}` : target;
}

const REFUSAL_KINDS: [string, (operation: string) => boolean][] = [
  ['write', operation => operation.startsWith('file-write')],
  ['read', operation => operation.startsWith('file-read')],
  ['network connection', operation => operation.startsWith('network')],
];

function describeRefusals(denials: readonly SandboxDenial[]): string {
  const parts = REFUSAL_KINDS.flatMap(([name, matches]) => {
    const group = denials.filter(denial => matches(denial.operation));
    return group.length === 0 ? [] : [`${group.length} ${name}${group.length === 1 ? '' : 's'}`];
  });
  const other = denials.filter(denial => !REFUSAL_KINDS.some(([, matches]) => matches(denial.operation))).length;
  if (other > 0) parts.push(`${other} other operation${other === 1 ? '' : 's'}`);
  return parts.join(', ');
}

/**
 * The note a sandboxed run that exited 0 carries when the sandbox still refused something, or null: the command
 * succeeded, so the refusal is not a failure to fix and not a reason to leave the sandbox.
 */
export function sandboxExitedZeroNote(
  outcome: { exitCode: number | null },
  denials: readonly SandboxDenial[] | null,
  home: string = homedir()
): string | null {
  if (outcome.exitCode !== 0 || denials === null || denials.length === 0) return null;
  const targets = [...new Set(denials.map(({ target }) => (target ? withTilde(target, home) : '')).filter(Boolean))];
  const shown = targets.slice(0, 3).join(', ');
  const more = targets.length > 3 ? `, and ${targets.length - 3} more` : '';
  const where = shown ? ` (${shown}${more})` : '';
  const matters = denials.some(denial => !isHarmlessDenial(denial, home))
    ? ' If what it refused matters, you may call again with `unsandboxed: true`.'
    : '';
  return `Exited 0. The sandbox refused ${describeRefusals(denials)}${where}, which did not stop the command.${matters}`;
}

export function looksLikeSandboxFailure(outcome: { stdout: string; stderr: string }): boolean {
  return SANDBOX_SIGNS.test(outcome.stderr) || SANDBOX_SIGNS.test(outcome.stdout);
}

function guessedNote(outcome: { stdout: string; stderr: string }): string | null {
  if (!looksLikeSandboxFailure(outcome)) return null;
  return [
    'This command ran in the sandbox, which may be what stopped it: it can write only inside the',
    'shared folders, their git folders and the temp folder, has no network beyond this computer (on Linux,',
    'not even servers on this computer), and',
    'cannot read credential folders. If that is the cause, run it again with `unsandboxed: true` and an',
    '`unsandboxed_reason` saying what it needs.',
  ].join(' ');
}

/**
 * The note a failed sandboxed run's result carries, or null. `denials` are what the sandbox denied during the run
 * (sandboxDenials.ts); null means they are unknown, and the output is matched for signs of the sandbox instead.
 */
export function sandboxFailureNote(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  denials: readonly SandboxDenial[] | null,
  home: string = homedir()
): string | null {
  if (outcome.exitCode === 0) return null;
  if (denials === null) return guessedNote(outcome);
  if (denials.length === 0) return null;
  const harmless = denials.filter(denial => isHarmlessDenial(denial, home));
  const blocking = denials.filter(denial => !isHarmlessDenial(denial, home));
  if (blocking.length === 0) {
    return [
      'The sandbox denied only writes to tool state or cache files, which do not stop a command:',
      listDenials(harmless),
      'The failure has another cause; running outside the sandbox will not fix it.',
    ].join('\n');
  }
  return [
    'The sandbox denied this command:',
    listDenials(blocking),
    'If the task needs one of these, call again with `unsandboxed: true` and an `unsandboxed_reason` naming it. ' +
      'If none of them is what failed, the failure has another cause.',
    ...(harmless.length > 0
      ? ['It also denied writes to tool state or cache files, which do not stop a command:', listDenials(harmless)]
      : []),
  ].join('\n');
}
