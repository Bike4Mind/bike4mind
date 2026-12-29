import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, platform, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { claudeConfigDirectory } from '../skills/claudeConfigDirectory';
import {
  BIKE4MIND_FOLDER_NAME,
  CLAUDE_FOLDER_NAME,
  CLAUDE_WORKING_STATE_FOLDERS,
  configFolderPlaces,
  configFolders,
  homePlaces,
  isProjectLoadedPath,
  isProjectSettingsPath,
  MANAGED_FOLDERS,
  projectDotFolders,
  projectLoadedPlaces,
  projectSettingsNamePrefix,
  protectedPlaceAt,
  type PlaceKind,
  type ProtectedPlace,
} from '../permissions/protectedPlaces';
import { nixDaemonAccess, type NixDaemonAccess } from './nixTrust';
import { bubblewrapArgs, bubblewrapPath } from './sandboxBubblewrap';
import { newDenialTag, tagDenyRules } from './sandboxDenials';
import type { InstallLaunch } from './sandboxInstalls';
import type { SandboxNetworkLaunch } from './sandboxNetwork';
import { guardForm, guardFormWithin, withDriveSpellings, withRealPath } from './paths';
import { resolveLoginShellVariables } from './userPath';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

const CREDENTIALS = 'It holds credentials.';
const SETTINGS = 'Permission and hook settings can only be changed by you.';
const EXECUTED = 'Claude Code runs what is in it without asking.';
const HISTORY = "Claude Code's session history is read-only.";

/**
 * A path no tool may write, whatever folder the user shared. `~` is expanded at build time.
 *
 * Reads cannot be confined to the granted folders without breaking every real command - `git`
 * alone needs /usr, /bin, the dynamic linker and its own config - so a secret is protected by
 * this deny list instead (`readable: false`). Everything else here is readable and only
 * write-protected: it is what would let a model grant itself permissions or run a command.
 */
interface Guard {
  path: string;
  readable: boolean;
  /** Shown to the model on refusal, so it stops retrying and asks the user. */
  reason: string;
  /** Also covers every sibling whose name starts with this one: the backups and temp copies beside it. */
  prefix?: boolean;
}

/** Secret stores outside Claude's folders, which no tool may read or write. */
const SECRET_GUARDS: readonly Guard[] = [
  { path: '~/.ssh', readable: false, reason: CREDENTIALS },
  { path: '~/.aws', readable: false, reason: CREDENTIALS },
  { path: '~/.gnupg', readable: false, reason: CREDENTIALS },
  { path: '~/.config/gcloud', readable: false, reason: CREDENTIALS },
  { path: '~/.bike4mind', readable: false, reason: CREDENTIALS },
  { path: '~/Library/Keychains', readable: false, reason: CREDENTIALS },
  { path: '~/.local/share/keyrings', readable: false, reason: CREDENTIALS },
  { path: '~/.password-store', readable: false, reason: CREDENTIALS },
  { path: '/etc/shadow', readable: false, reason: CREDENTIALS },
];

/**
 * Login token files only the full sandbox makes unreadable. Kept out of `SECRET_GUARDS`, which the approval check also
 * reads: a command naming one would then ask. `~/.npmrc` is left readable, since every pnpm command loads it.
 */
const LOGIN_TOKEN_FILES = ['~/.git-credentials', '~/.netrc', '~/.docker/config.json'];

type LoginTokenPlaces = {
  paths: string[];
  /** gh exits on a config folder it cannot read, so when the user has one a sandboxed gh is given another. */
  hasGhFolder: boolean;
};

/**
 * The login token files and gh's config folders, from the environment a command gets (commandLaunch.ts `commandEnv`).
 * A gh folder that holds a shared folder, home or temp is covered by its hosts file alone.
 */
async function loginTokenPlaces(roots: readonly string[]): Promise<LoginTokenPlaces> {
  const env = { ...(await resolveLoginShellVariables()), ...process.env };
  const folders = [
    expandHome('~/.config/gh'),
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, 'gh')] : []),
    ...(env.GH_CONFIG_DIR ? [env.GH_CONFIG_DIR] : []),
  ].filter(folder => isAbsolute(folder));
  const kept = [...roots, homedir(), tmpdir()].flatMap(withRealPath);
  const holdsKept = (folder: string): boolean =>
    withRealPath(folder).some(spelling => kept.some(path => isInside(spelling, path)));
  return {
    paths: [
      ...LOGIN_TOKEN_FILES.map(expandHome),
      ...folders.filter(folder => !holdsKept(folder)),
      // Named as well as its folder, for a hosts file that links elsewhere.
      ...folders.map(folder => join(folder, 'hosts.yml')),
    ],
    hasGhFolder: folders.some(isFolder),
  };
}

const REASONS: Readonly<Record<PlaceKind, string>> = {
  credentials: CREDENTIALS,
  permissions: SETTINGS,
  code: EXECUTED,
  instructions: HISTORY,
};

/** What a place of the protected-places table is as a guard: a subpath, or a prefix for a name that has siblings. */
function guardOf(place: ProtectedPlace, base: string): Guard | null {
  if ('otherFiles' in place.name) return null;
  const path = 'whole' in place.name ? base : join(base, 'exact' in place.name ? place.name.exact : place.name.prefix);
  return {
    path,
    readable: place.readable,
    reason: REASONS[place.kind],
    ...('prefix' in place.name ? { prefix: true } : {}),
  };
}

/** The guards the file tools refuse whatever was granted: the table's entries flagged for them, in each config folder. */
function tableGuards(home: string): Guard[] {
  const folders = configFolders(home);
  const guardsOf = (places: readonly ProtectedPlace[], bases: readonly string[]): Guard[] =>
    places
      .filter(place => place.refusedByFileTools)
      .flatMap(place => bases.map(base => guardOf(place, base)))
      .filter((guard): guard is Guard => guard !== null);
  return [
    ...guardsOf(configFolderPlaces(), folders),
    ...guardsOf(homePlaces(), [home]),
    ...MANAGED_FOLDERS.map(path => ({ path, readable: true, reason: SETTINGS })),
  ];
}

/**
 * Character devices a command must be able to write to.
 *
 * `(deny file-write*)` covers these too, and without them `2>/dev/null` - the single commonest
 * thing in a shell command - fails with "Operation not permitted" on every redirect. Named one
 * by one rather than allowing /dev wholesale, which would also hand over the disk devices.
 */
const WRITABLE_DEVICES = [
  '/dev/null',
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/stdin',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/tty',
  '/dev/dtracehelper',
];

export interface SandboxedCommand {
  executable: string;
  args: string[];
  /** Windows only: the `COMMAND_TAG_ENV` value that marks this command's processes (see commandTree.ts). */
  processTag?: string;
  /** Variables the launch needs in the child's environment, merged in by `commandEnv`. */
  env?: Readonly<Record<string, string>>;
  /** Git config entries `commandEnv` appends to the environment's own `GIT_CONFIG_*` entries. */
  gitConfig?: readonly (readonly [key: string, value: string])[];
  /** Set when the command runs in this WSL distro through wsl.exe. */
  wslDistro?: string;
  /** Set when the command runs under the Seatbelt profile (sandbox.ts). */
  sandboxed?: true;
  /** With `sandboxed`: the tag the profile's deny rules report under (sandboxDenials.ts). */
  denialTag?: string;
  /** Removes the generated profile. Always call it, including on failure. */
  cleanup(): Promise<void>;
}

let expanded: { key: string; guards: readonly Guard[] } | null = null;

/** Expanded once per home folder and config folder; tests point HOME somewhere else per run. */
function guards(): readonly Guard[] {
  const home = homedir();
  const key = `${home}\0${claudeConfigDirectory(process.env, home)}`;
  if (expanded?.key !== key) {
    expanded = {
      key,
      guards: [...SECRET_GUARDS.map(guard => ({ ...guard, path: expandHome(guard.path) })), ...tableGuards(home)],
    };
  }
  return expanded.guards;
}

/**
 * Seatbelt rules for every place of the protected-places table in each Claude config folder and in the home
 * folder, so both profiles deny exactly the table: `reads` also denies reading the unreadable places. A file
 * directly in a config folder is matched by its vnode type, as a folder directly in it is working state; the
 * folder itself may not be unlinked, renamed or replaced by a link. `engine` leaves the entries flagged `engineState`
 * writable: what an agent CLI keeps in the folder in normal operation.
 */
function protectedPlaceRules(reads: boolean, engine = false): string[] {
  const home = homedir();
  const lines: string[] = [];
  const entry = (place: ProtectedPlace, base: string): void => {
    if (engine && place.engineState) return;
    for (const path of withRealPath(base)) {
      const folder = caselessRegexLiteral(path);
      if ('otherFiles' in place.name) {
        for (const type of ['REGULAR-FILE', 'SYMLINK']) {
          lines.push(`(deny file-write* (require-all (regex #"^${folder}/[^/]+$") (vnode-type ${type})))`);
        }
        continue;
      }
      const operations = reads && !place.readable ? 'file-read* file-write*' : 'file-write*';
      if ('whole' in place.name) {
        lines.push(`(deny ${operations} (regex #"^${folder}(/|$)"))`);
        continue;
      }
      const name = caselessRegexLiteral('exact' in place.name ? place.name.exact : place.name.prefix);
      const end = 'prefix' in place.name ? '' : '(/|$)';
      lines.push(`(deny ${operations} (regex #"^${folder}/${name}${end}"))`);
    }
  };
  for (const folder of configFolders(home)) {
    for (const place of configFolderPlaces()) entry(place, folder);
    for (const path of withRealPath(folder)) {
      lines.push(`(deny file-write-unlink (regex #"^${caselessRegexLiteral(path)}$"))`);
    }
  }
  for (const place of homePlaces()) entry(place, home);
  for (const folder of MANAGED_FOLDERS) {
    for (const path of withRealPath(folder)) {
      lines.push(`(deny file-write* (regex #"^${caselessRegexLiteral(path)}(/|$)"))`);
    }
  }
  return lines;
}

/**
 * The config folders whose working-state folders both profiles open: none that is the home folder or holds it. The
 * shell check releases a missing working-state folder in these only (shellTools.ts `reachesProtected`).
 */
export function workingStateConfigFolders(): string[] {
  const home = homedir();
  return configFolders(home).filter(folder => !isInside(folder, home));
}

/**
 * Allowances for the working-state folders in each config folder, matched on the name with any letter case, as
 * the file system compares it. The config folder itself is not matched: it may not be renamed onto or replaced.
 */
function claudeWorkingStateRules(): string[] {
  return workingStateConfigFolders()
    .flatMap(withRealPath)
    .flatMap(folder =>
      CLAUDE_WORKING_STATE_FOLDERS.map(
        name => `(allow file-write* (regex #"^${caselessRegexLiteral(folder)}/${caselessRegexLiteral(name)}(/|$)"))`
      )
    );
}

/** The names under which any folder's `.claude` may not be linked or unlinked, and a project's settings written. */
function claudeFolderRules(): string[] {
  const claude = caselessRegexLiteral(CLAUDE_FOLDER_NAME);
  return [
    `(deny file-write* (regex #"/${claude}/${caselessRegexLiteral(projectSettingsNamePrefix())}[^/]*$"))`,
    ...projectLoadedPlaces().map(place => {
      const name = caselessRegexLiteral(
        'exact' in place.name ? place.name.exact : 'prefix' in place.name ? place.name.prefix : ''
      );
      const folder = place.folder ? `${caselessRegexLiteral(place.folder)}/` : '';
      return `(deny file-write* (regex #"/${folder}${name}${'exact' in place.name ? '(/|$)' : '[^/]*$'}"))`;
    }),
    // Nothing may create a `.claude` entry (mkdir, rename or move, link, symlink, copy): a folder built under
    // another name and moved into place, or a symlink, would carry settings past the regex above, which only
    // ever sees the resolved path. A rename is checked as a create on its destination name.
    `(deny file-write-create (regex #"/${claude}$"))`,
    `(deny file-write-unlink (regex #"/${claude}$"))`,
    // The same for any other dot folder that holds a protected project place: it may not be built elsewhere and
    // renamed into place, nor renamed away.
    ...projectDotFolders()
      .filter(folder => folder !== CLAUDE_FOLDER_NAME)
      .flatMap(folder => [
        `(deny file-write-create (regex #"/${caselessRegexLiteral(folder)}$"))`,
        `(deny file-write-unlink (regex #"/${caselessRegexLiteral(folder)}$"))`,
      ]),
  ];
}

const protectedWrites = new Set<string>();

/**
 * Names a file whose writes both profiles deny, whatever folders a command was granted: the sandbox network
 * allowlist (SandboxNetworkStore), which only the main process may change. The prefix match also covers the
 * temporary sibling an atomic write uses.
 */
export function registerProtectedWrite(path: string): void {
  protectedWrites.add(path);
}

function protectedWriteRules(): string[] {
  return [...protectedWrites]
    .flatMap(withRealPath)
    .map(path => `(deny file-write* (prefix "${escapeProfilePath(path)}"))`);
}

/** The secret stores, home-expanded: what no tool may read, let alone write. */
export function secretPaths(): string[] {
  return guards()
    .filter(guard => !guard.readable)
    .map(guard => guard.path);
}

/** Every place of the protected-places table and the secret stores, home-expanded (sandboxInstalls.ts `safeStore`). */
export function protectedPlacePaths(): string[] {
  return [...guards().map(guard => guard.path), ...protectedWrites];
}

/** The spellings a guard path is compared under (paths.ts `withRealPath`). */
export type GuardSpellings = (guardPath: string) => string[];

/**
 * `withRealPath` remembered per guard, for one decision that checks many paths: resolving every guard
 * again for each path is most of the cost of a shell approval. Never keep one past the decision it
 * was made for, since a link created afterwards would be missed.
 */
export function guardSpellingsForDecision(): GuardSpellings {
  const known = new Map<string, string[]>();
  return guardPath => {
    let spellings = known.get(guardPath);
    if (!spellings) {
      spellings = withRealPath(guardPath);
      known.set(guardPath, spellings);
    }
    return spellings;
  };
}

/**
 * Why `candidates` may not be read or written, or undefined when nothing protects them.
 *
 * The caller passes every spelling it has of one target - the lexical path and the one with
 * symlinks resolved - and each guard is compared under its own resolved spelling too, so a
 * symlink on either side cannot slip past.
 */
export function protectionFor(
  candidates: readonly string[],
  access: 'read' | 'write',
  spellings: GuardSpellings = withRealPath
): string | undefined {
  // macOS and Windows volumes are case-insensitive by default, and realpath keeps the caller's
  // casing for a name that does not exist yet: `.claude/Settings.local.json` would create the
  // very file Claude Code loads. Folding everywhere only ever refuses more.
  const folded = withDriveSpellings(candidates).map(fold);
  for (const guard of guards()) {
    if (access === 'read' && guard.readable) continue;
    for (const spelling of spellings(guard.path).map(fold)) {
      if (
        folded.some(candidate => (guard.prefix ? candidate.startsWith(spelling) : guardFormWithin(spelling, candidate)))
      ) {
        return guard.reason;
      }
    }
  }
  if (access === 'write' && folded.some(candidate => isProjectSettingsPath(candidate))) return SETTINGS;
  return undefined;
}

/**
 * Whether a write to any of `candidates` changes what Claude loads or runs next time without being refused: a
 * project's `.mcp.json`, hooks, skills, commands, agents or output styles, or an entry of a Claude config folder
 * that `protectionFor` leaves to the file tools' ask. Both give the shell's `protected-location` reason, so the
 * file tools and the shell stop for the same places. Pass every spelling of the target, as for `protectionFor`.
 */
export function writesLoadedPlace(candidates: readonly string[]): boolean {
  const spellings = [...candidates.map(candidate => guardForm(candidate)), ...withDriveSpellings(candidates).map(fold)];
  if (spellings.some(isProjectLoadedPath)) return true;
  return configFolders(homedir()).some(folder =>
    withRealPath(folder).some(real =>
      [guardForm(real), fold(real)].some(root =>
        spellings.some(candidate => {
          const place = protectedPlaceAt(root, candidate);
          return place !== undefined && !place.refusedByFileTools;
        })
      )
    )
  );
}

function fold(path: string): string {
  return guardForm(path).toLowerCase();
}

/** Whether this machine has Seatbelt (macOS `sandbox-exec`), which the profile-based launcher and its exec tests need. */
export function seatbeltAvailable(): boolean {
  if (platform() !== 'darwin') return false;
  try {
    accessSync(SANDBOX_EXEC, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a protected place that does not exist when a command starts can still be created by it. Seatbelt denies the
 * place by name; bubblewrap mounts only paths that exist at launch, so on Linux a call that writes through what the
 * shell scan did not read must still ask (sandboxRouting.ts `containsUnreadWrites`).
 */
export function protectedPlacesCreatable(): boolean {
  return platform() === 'linux';
}

/** Whether a shell command can be confined on this machine: Seatbelt on macOS, bubblewrap on Linux. */
export function sandboxAvailable(): boolean {
  if (platform() === 'linux') return bubblewrapPath() !== null;
  return seatbeltAvailable();
}

/**
 * Seatbelt profiles are S-expressions. Inside a quoted string only the quote and the backslash
 * can end it early, and nothing else can reach the expression parser to inject a directive.
 */
function escapeProfilePath(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** `value` as `profileRegexLiteral` writes it, with every letter matching either case: the file system ignores case. */
export function caselessRegexLiteral(value: string): string {
  return [...value]
    .map(character =>
      /[a-z]/i.test(character)
        ? `[${character.toLowerCase()}${character.toUpperCase()}]`
        : profileRegexLiteral(character)
    )
    .join('');
}

/**
 * `value` matched literally inside a `#"..."` regex. Characters that are awkward to escape there (the quote,
 * the backslash, `^` and `]`) become `.`, which only ever widens a deny.
 */
function profileRegexLiteral(value: string): string {
  return value.replace(/["\\^\].[$()*+?{}|]/g, character => ('"\\^]'.includes(character) ? '.' : `[${character}]`));
}

/**
 * What makes git run a program, in the git folder `gitDirectory` (a regex prefix) and in its submodules' and
 * linked worktrees' folders. Anchored at those levels so a branch named `config` under `refs/` stays writable.
 */
function gitControl(gitDirectory: string): string {
  return `${gitDirectory}/((modules/.+|worktrees/[^/]+)/)?(hooks(/|$)|config$|config[.]worktree$|commondir$)`;
}

function expandHome(value: string): string {
  return value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
}

/**
 * The profile that confines a shell command.
 *
 * Seatbelt is last-match-wins, so the order is load-bearing: the blanket write denial has to
 * precede the per-root allowances, and the guard denials have to come after ALL of them -
 * otherwise granting the home folder would re-open ~/.ssh for writing.
 *
 * Network stays on this computer: loopback (tests, dev servers, local model servers) and Unix
 * sockets under the shared folders and the command's own `socketDirectory`. The shared temp
 * folders are left out: other programs' servers listen there (tmux, the launchd ssh-agent) and
 * would run what they are sent outside the sandbox. The one exception is the sockets local test tools
 * make there, by their exact names (tsx, mongod). Name lookups go through a socket outside
 * them, so an outside host fails fast as "could not resolve". A command that needs the network
 * is routed around the sandbox before it starts (sandboxRouting.ts), through the approval gate.
 *
 * Starting a program outside the sandbox is denied too: LaunchServices (`open`), Apple events
 * (`osascript`) and launchd jobs would each run it unconfined.
 *
 * `nix` is set only for a call that is a lone `nix shell|develop|run` (sandboxRouting.ts `nixDaemonCall`), when the
 * daemon says this user is not trusted (nixTrust.ts): the daemon's socket, by exact path, and Desktop's own Nix cache
 * folder. The daemon fetches over the network for its clients and anything the call runs inherits the socket, so
 * shellApproval does not count such a call as contained.
 *
 * `installFolders` is set only for an npm-family install on the proxy route (sandboxInstalls.ts `installLaunch`):
 * the user's pnpm store and Desktop's npm and pnpm caches, granted before the protected-place denials below.
 *
 * `sockets` is set only for a call with the GitHub read grant (sandboxNetwork.ts): its own gh socket, by exact path.
 *
 * `loginTokens` (`loginTokenPlaces`) keep their metadata readable, so a tool that only looks for one is not stopped.
 */
export function buildProfile(
  writableRoots: readonly string[],
  alwaysDenied: readonly string[],
  git: GitDirectories = { writable: [], protected: [] },
  socketDirectory?: string,
  nix: NixDaemonAccess | null = null,
  installFolders: readonly string[] = [],
  sockets: readonly string[] = [],
  loginTokens: readonly string[] = []
): string {
  const shared = [...writableRoots, ...git.writable].flatMap(withRealPath);
  const writable = [...shared, ...withRealPath(tmpdir())];
  const socketRoots = [...shared, ...(socketDirectory ? withRealPath(socketDirectory) : [])];
  const lines = [
    '(version 1)',
    '(allow default)',
    '',
    '(deny file-write*)',
    ...writable.map(root => `(allow file-write* (subpath "${escapeProfilePath(root)}"))`),
    '(allow file-write* (subpath "/tmp"))',
    '(allow file-write* (subpath "/private/tmp"))',
    ...claudeWorkingStateRules(),
    ...WRITABLE_DEVICES.map(device => `(allow file-write* (literal "${device}"))`),
    '(allow file-write* (subpath "/dev/fd"))',
    ...(nix
      ? withRealPath(nix.cacheDirectory).map(dir => `(allow file-write* (subpath "${escapeProfilePath(dir)}"))`)
      : []),
    ...installFolders.flatMap(withRealPath).map(dir => `(allow file-write* (subpath "${escapeProfilePath(dir)}"))`),
    '',
    '(deny network*)',
    // Bind and accept only: a socket's local address counts as localhost before it is bound, so a
    // `network*` local rule would also let outbound traffic to any address through.
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network* (remote ip "localhost:*"))',
    ...LOOPBACK_DENIED_PORTS.map(port => `(deny network-outbound (remote ip "localhost:${port}"))`),
    ...socketRoots.flatMap(root => [
      `(allow network* (local unix-socket (subpath "${escapeProfilePath(root)}")))`,
      `(allow network-outbound (remote unix-socket (subpath "${escapeProfilePath(root)}")))`,
    ]),
    ...[...(nix?.sockets ?? []), ...sockets]
      .flatMap(withRealPath)
      .map(socket => `(allow network-outbound (remote unix-socket (literal "${escapeProfilePath(socket)}")))`),
    // Test tools' sockets in the shared temp folders, matched by the exact name each makes: tsx's IPC pipe, which
    // its own child connects to, and mongod's default socket (mongodb-memory-server), bind and accept only.
    ...withRealPath(tmpdir()).flatMap(temp => {
      const pipe = `regex #"^${profileRegexLiteral(temp)}/tsx-[0-9]+/[0-9]+[.]pipe$"`;
      return [
        `(allow network-bind network-inbound network-outbound (local unix-socket (${pipe})))`,
        `(allow network-outbound (remote unix-socket (${pipe})))`,
      ];
    }),
    '(allow network-bind network-inbound (local unix-socket (regex #"^/private/tmp/mongodb-[0-9]+[.]sock$")))',
    '',
    '(deny lsopen)',
    '(deny appleevent-send)',
    // Without the lookup an Apple event fails at once rather than after its two-minute timeout.
    '(deny mach-lookup (global-name "com.apple.coreservices.appleevents"))',
    // The binary rule fails fast with a clear error; the operation rule holds for any route to launchd.
    '(deny process-exec (literal "/bin/launchctl"))',
    '(deny job-creation)',
    // cfprefsd writes preference files on the caller's behalf, outside the file-write rules above.
    '(deny user-preference-write)',
    '',
  ];
  for (const path of git.protected.flatMap(withRealPath)) {
    lines.push(`(deny file-write* (subpath "${escapeProfilePath(path)}"))`);
  }
  // Every repository under a shared folder, not only the one at its root: a nested repo, a submodule
  // (`.git/modules/*`) and another worktree (`.git/worktrees/*`). Writing `.git` itself is denied too,
  // so it cannot be renamed away and back around these rules, nor a `.git` file repointed elsewhere.
  for (const root of writableRoots.flatMap(withRealPath)) {
    const dotGit = `^${profileRegexLiteral(root)}/(.*/)?\\.git`;
    lines.push(`(deny file-write* (regex #"${dotGit}$"))`, `(deny file-write* (regex #"${gitControl(dotGit)}"))`);
  }
  for (const folder of git.writable.flatMap(withRealPath)) {
    lines.push(`(deny file-write* (regex #"${gitControl(`^${profileRegexLiteral(folder)}`)}"))`);
  }

  lines.push(...claudeFolderRules());
  for (const guard of guards()) {
    const operations = guard.readable ? 'file-write*' : 'file-read* file-write*';
    const filter = guard.prefix ? 'prefix' : 'subpath';
    for (const path of withRealPath(guard.path)) {
      lines.push(`(deny ${operations} (${filter} "${escapeProfilePath(path)}"))`);
    }
  }
  lines.push(...protectedPlaceRules(true));
  for (const denied of alwaysDenied.flatMap(withRealPath)) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeProfilePath(denied)}"))`);
  }
  for (const path of new Set(loginTokens.flatMap(withRealPath))) {
    lines.push(`(deny file-read-data file-write* (subpath "${escapeProfilePath(path)}"))`);
  }
  // A path rule follows the name, not the folder: renaming a protected path's parent (`mv ~/.config ~/.c`)
  // would carry what is inside out from under it.
  const guarded = [
    ...guards().flatMap(guard => withRealPath(guard.path)),
    ...alwaysDenied.flatMap(withRealPath),
    ...loginTokens.flatMap(withRealPath),
    ...git.protected.flatMap(withRealPath),
  ];
  for (const ancestor of new Set(guarded.flatMap(ancestorsOf))) {
    lines.push(`(deny file-write-unlink (literal "${escapeProfilePath(ancestor)}"))`);
  }

  lines.push(...protectedWriteRules());
  return `${lines.join('\n')}\n`;
}

/**
 * The profile for a command that runs outside the full sandbox: everything is allowed except writing the
 * protected locations (`alwaysDenied`: Desktop's own data) and every place of the protected-places table. No
 * read, network or folder limits, so tools behave as they do unconfined. Seatbelt resolves each path as the
 * command runs, so a path built at run time is denied the same as one written out. Both profiles take their
 * Claude places from `protectedPlaceRules`.
 */
export function buildProtectedOnlyProfile(alwaysDenied: readonly string[], variant: GuardVariant = 'default'): string {
  const lines = ['(version 1)', '(allow default)', '', ...protectedPlaceRules(false, variant === 'engine')];
  for (const denied of alwaysDenied.flatMap(withRealPath)) {
    lines.push(`(deny file-write* (subpath "${escapeProfilePath(denied)}"))`);
  }
  lines.push(...claudeFolderRules());
  // A path rule follows the name, not the folder: renaming a protected path's parent would carry it out.
  for (const ancestor of new Set(alwaysDenied.flatMap(withRealPath).flatMap(ancestorsOf))) {
    lines.push(`(deny file-write-unlink (literal "${escapeProfilePath(ancestor)}"))`);
  }
  lines.push(...protectedWriteRules());
  return `${lines.join('\n')}\n`;
}

/**
 * Which protected-paths profile: `default` denies every place of the table; `engine` leaves the `engineState` ones
 * writable, for a command that only runs an agent CLI (sandboxRouting.ts `agentCliOnly`).
 */
export type GuardVariant = 'default' | 'engine';

/** Wrap `command` in the protected-locations-only profile (buildProtectedOnlyProfile). */
export async function protectedOnlyCommand(
  command: string,
  alwaysDenied: readonly string[],
  variant: GuardVariant = 'default',
  /** Linux only: the granted folders, whose repositories' hooks and config and whose `.claude` folders are covered too. */
  roots: readonly string[] = []
): Promise<SandboxedCommand> {
  if (platform() === 'linux') return bubblewrapGuardCommand(command, alwaysDenied, variant, roots);
  const directory = await mkdtemp(join(tmpdir(), 'b4m-desktop-guard-'));
  const profilePath = join(directory, 'profile.sb');
  await writeFile(profilePath, buildProtectedOnlyProfile(alwaysDenied, variant), { encoding: 'utf8', mode: 0o600 });
  return {
    executable: SANDBOX_EXEC,
    args: ['-f', profilePath, '/bin/bash', '-c', command],
    cleanup: () => rm(directory, { recursive: true, force: true }).catch(() => undefined),
  };
}

/**
 * Wrap `command` so it can write only inside `writableRoots`.
 *
 * `alwaysDenied` is for paths this app must protect regardless of what the user granted - above
 * all its own userData folder, which holds the access token. Without that entry a granted home
 * folder would let a command read the token straight out of the vault, which breaks the
 * rule that the access token never leaves the main process.
 */
export async function sandboxCommand(
  command: string,
  writableRoots: readonly string[],
  alwaysDenied: readonly string[],
  /** Set only for a call routed through the sandbox proxy (sandboxNetwork.ts); the profile is the same either way. */
  network?: SandboxNetworkLaunch,
  /** Only for a lone `nix shell|develop|run` call (sandboxRouting.ts `nixDaemonCall`); the daemon is asked each time. */
  nixDaemon = false,
  /** Only for an npm-family install on the proxy route (sandboxInstalls.ts `installLaunch`). */
  install?: InstallLaunch
): Promise<SandboxedCommand> {
  if (platform() === 'linux') {
    return bubblewrapFullCommand(command, writableRoots, alwaysDenied, network, install);
  }
  const directory = await mkdtemp(join(tmpdir(), 'b4m-desktop-sandbox-'));
  const profilePath = join(directory, 'profile.sb');
  const git = await gitDirectories(writableRoots);
  const denialTag = newDenialTag();
  const nix = nixDaemon ? await nixDaemonAccess() : null;
  const loginTokens = await loginTokenPlaces(writableRoots);
  const ghFolder = loginTokens.hasGhFolder ? join(directory, 'gh') : null;
  if (ghFolder) await mkdir(ghFolder, { mode: 0o700 });
  await writeFile(
    profilePath,
    tagDenyRules(
      buildProfile(
        writableRoots,
        alwaysDenied,
        git,
        directory,
        nix,
        install?.folders,
        network?.sockets,
        loginTokens.paths
      ),
      denialTag
    ),
    {
      encoding: 'utf8',
      mode: 0o600,
    }
  );

  return {
    executable: SANDBOX_EXEC,
    // The command reaches bash as a single argv entry, never through a shell of our own, so
    // nothing here can be re-split or re-expanded on the way.
    args: ['-f', profilePath, '/bin/bash', '-c', command],
    sandboxed: true,
    denialTag,
    ...(ghFolder || network || nix || install
      ? {
          env: {
            ...(ghFolder ? { GH_CONFIG_DIR: ghFolder } : {}),
            ...network?.env,
            ...(nix ? { NIX_CACHE_HOME: nix.cacheDirectory } : {}),
            ...install?.env,
          },
        }
      : {}),
    ...(network ? { gitConfig: network.gitConfig } : {}),
    cleanup: () => rm(directory, { recursive: true, force: true }).catch(() => undefined),
  };
}

/**
 * What bubblewrap needs of the protected places. It mounts paths and cannot match names, so each place is resolved
 * to the paths that exist now: a prefix to the siblings found beside it, `otherFiles` to the files in the folder.
 * `reads` also hides the unreadable places. A place that does not exist yet cannot be mounted over; the full
 * sandbox covers that for the Claude config folders by mounting each folder whole (`bubblewrapFullCommand`).
 */
function protectedPlaceMounts(reads: boolean, engine = false): { readOnly: string[]; hidden: string[] } {
  const home = homedir();
  const mounts = { readOnly: [] as string[], hidden: [] as string[] };
  const add = (place: ProtectedPlace, base: string): void => {
    if (engine && place.engineState) return;
    const target = reads && !place.readable ? mounts.hidden : mounts.readOnly;
    for (const folder of withRealPath(base)) {
      if ('whole' in place.name) target.push(folder);
      else if ('exact' in place.name) target.push(join(folder, place.name.exact));
      else {
        const wanted = 'prefix' in place.name ? place.name.prefix : null;
        for (const entry of entriesOf(folder)) {
          if (wanted === null ? !entry.directory : entry.name.startsWith(wanted)) target.push(join(folder, entry.name));
        }
      }
    }
  };
  for (const folder of configFolders(home)) for (const place of configFolderPlaces()) add(place, folder);
  for (const place of homePlaces()) add(place, home);
  mounts.readOnly.push(...MANAGED_FOLDERS.flatMap(withRealPath));
  return mounts;
}

function entriesOf(folder: string): { name: string; directory: boolean }[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      directory: entry.isDirectory(),
    }));
  } catch {
    return [];
  }
}

/** A guard's paths on disk: the path itself, and for a prefix guard the siblings that start with its name. */
function guardPaths(guard: Guard): string[] {
  if (!guard.prefix) return withRealPath(guard.path);
  const name = guard.path.slice(dirname(guard.path).length + 1);
  return withRealPath(dirname(guard.path)).flatMap(folder =>
    entriesOf(folder)
      .filter(entry => entry.name.startsWith(name))
      .map(entry => join(folder, entry.name))
  );
}

const SCAN_MAX_DEPTH = 4;
const SCAN_MAX_FOLDERS = 3_000;
/** The existing entries of the project's `.bike4mind` folder `folderPath` that the protected-places table lists. */
function loadedPlacesIn(folderPath: string, name: string): string[] {
  return projectLoadedPlaces()
    .filter(place => place.folder === name && 'exact' in place.name)
    .map(place => join(folderPath, 'exact' in place.name ? place.name.exact : ''))
    .filter(isFolder);
}

/** Whether a file directly in a project folder is one the table lists by name (`.mcp.json` and its backups). */
function loadedRootFile(name: string): boolean {
  return projectLoadedPlaces().some(
    place => place.folder === undefined && 'prefix' in place.name && name.startsWith(place.name.prefix)
  );
}

const SCAN_SKIPPED = new Set(['node_modules', '.git', CLAUDE_FOLDER_NAME]);
/** Roots whose scan already logged that it stopped early, so a busy session does not repeat the line on every call. */
const truncatedScans = new Set<string>();

/**
 * The `.git` entries (a folder, or the pointer file of a linked worktree or submodule), `.claude` folders and the
 * other project places the protected-places table lists (`.bike4mind/commands`, `.mcp.json`) in and
 * under `roots`, found by a bounded walk that skips `node_modules`, does not follow links and stops at a fixed depth
 * and count. They are what makes git or Claude Code run a program, in every repository a command can reach. A repository
 * below the bounds is not found, so the first scan of a root that stops early is logged.
 */
function projectFolders(roots: readonly string[]): { git: string[]; claude: string[] } {
  const found = { git: [] as string[], claude: [] as string[] };
  let visited = 0;
  let stoppedBy: 'depth' | 'count' | null = null;
  const walk = (folder: string, depth: number): void => {
    if (visited++ >= SCAN_MAX_FOLDERS) {
      stoppedBy = 'count';
      return;
    }
    for (const entry of entriesOf(folder)) {
      if (entry.name === '.git') found.git.push(join(folder, entry.name));
      else if (entry.name === CLAUDE_FOLDER_NAME && entry.directory) found.claude.push(join(folder, entry.name));
      else if (entry.name === BIKE4MIND_FOLDER_NAME && entry.directory) {
        for (const inner of loadedPlacesIn(join(folder, entry.name), BIKE4MIND_FOLDER_NAME)) found.claude.push(inner);
      } else if (!entry.directory && loadedRootFile(entry.name)) found.claude.push(join(folder, entry.name));
      else if (entry.directory && !SCAN_SKIPPED.has(entry.name)) {
        if (depth < SCAN_MAX_DEPTH) walk(join(folder, entry.name), depth + 1);
        else stoppedBy ??= 'depth';
      }
    }
  };
  for (const root of roots.flatMap(withRealPath)) {
    visited = 0;
    stoppedBy = null;
    walk(root, 0);
    if (stoppedBy !== null && !truncatedScans.has(root)) {
      truncatedScans.add(root);
      console.warn(
        `SANDBOX: the scan of ${root} for repositories and .claude folders stopped at its ${stoppedBy === 'depth' ? `depth limit (${SCAN_MAX_DEPTH})` : `folder limit (${SCAN_MAX_FOLDERS})`}; the scan stopped at its limit`
      );
    }
  }
  return { git: [...new Set(found.git)], claude: [...new Set(found.claude)] };
}

/** What would make git run a program, in each git folder and in its submodules' and linked worktrees' folders. */
function gitControlMounts(git: GitDirectories, nested: readonly string[]): string[] {
  const names = ['config', 'config.worktree', 'commondir', 'hooks'];
  const folders = new Set([...git.protected.map(path => dirname(path)), ...nested]);
  for (const folder of [...folders]) {
    for (const group of ['modules', 'worktrees']) {
      for (const entry of entriesOf(join(folder, group))) {
        if (entry.directory) folders.add(join(folder, group, entry.name));
      }
    }
  }
  return [...folders].flatMap(folder => names.map(name => join(folder, name)));
}

/**
 * Where the protected places of the Claude config folders are mounted: each folder whole, read-only, since a
 * protected file in it that does not exist yet cannot be mounted over. `reopened` are the folders and files inside
 * that stay writable: the working-state folders and, for a command that only runs an agent CLI (`engine`), what the
 * CLI keeps there in normal operation and every name the table does not protect.
 */
function configFolderMounts(engine: boolean): { readOnly: string[]; reopened: string[] } {
  const configs = workingStateConfigFolders().flatMap(withRealPath);
  const reopened = configs.flatMap(folder => CLAUDE_WORKING_STATE_FOLDERS.map(name => join(folder, name)));
  if (engine) {
    for (const folder of configs) {
      for (const entry of entriesOf(folder)) {
        const place = protectedPlaceAt(guardForm(folder), guardForm(join(folder, entry.name)));
        if (!place || place.engineState) reopened.push(join(folder, entry.name));
      }
    }
  }
  return { readOnly: configs, reopened };
}

async function bubblewrapFullCommand(
  command: string,
  writableRoots: readonly string[],
  alwaysDenied: readonly string[],
  network?: SandboxNetworkLaunch,
  install?: InstallLaunch
): Promise<SandboxedCommand> {
  const executable = bubblewrapPath();
  if (!executable) throw new Error('bubblewrap is unavailable on this machine, so the command was not run.');
  const git = await gitDirectories(writableRoots);
  const places = protectedPlaceMounts(true);
  const project = projectFolders(writableRoots);
  const config = configFolderMounts(false);
  const loginTokens = await loginTokenPlaces(writableRoots);
  const hidden = [...alwaysDenied.flatMap(withRealPath), ...places.hidden, ...loginTokens.paths];
  const readOnly = [
    ...places.readOnly,
    ...config.readOnly,
    ...gitControlMounts(git, project.git.filter(isFolder)),
    ...project.claude,
    ...[...protectedWrites].flatMap(withRealPath),
  ];
  for (const guard of guards()) (guard.readable ? readOnly : hidden).push(...guardPaths(guard));
  const args = bubblewrapArgs({
    command,
    base: 'read-only',
    isolated: true,
    writable: [...writableRoots, ...git.writable, ...(install?.folders ?? [])],
    writableOver: config.reopened,
    pinned: project.git,
    readOnly,
    hidden,
    ...(network?.bridge ? { bridge: network.bridge } : {}),
  });
  return {
    executable,
    args,
    sandboxed: true,
    ...(network || install ? { env: { ...network?.env, ...install?.env } } : {}),
    ...(network ? { gitConfig: network.gitConfig } : {}),
    cleanup: async () => undefined,
  };
}

async function bubblewrapGuardCommand(
  command: string,
  alwaysDenied: readonly string[],
  variant: GuardVariant,
  roots: readonly string[]
): Promise<SandboxedCommand> {
  const executable = bubblewrapPath();
  if (!executable) throw new Error('bubblewrap is unavailable on this machine, so the command was not run.');
  const places = protectedPlaceMounts(false, variant === 'engine');
  const config = configFolderMounts(variant === 'engine');
  const git = await gitDirectories(roots);
  const project = projectFolders(roots);
  const args = bubblewrapArgs({
    command,
    base: 'writable',
    isolated: false,
    writable: [],
    writableOver: config.reopened,
    pinned: project.git,
    readOnly: [
      ...places.readOnly,
      ...config.readOnly,
      ...gitControlMounts(git, project.git.filter(isFolder)),
      ...project.claude,
      ...alwaysDenied.flatMap(withRealPath),
      ...[...protectedWrites].flatMap(withRealPath),
    ],
    hidden: [],
  });
  return { executable, args, cleanup: async () => undefined };
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Loopback ports that hand out a shell or the screen: Remote Login and Screen Sharing. */
const LOOPBACK_DENIED_PORTS = [22, 5900];

export interface GitDirectories {
  /** Git folders outside the roots that the roots' repositories write to: a worktree's own and the shared one. */
  writable: string[];
  /** What would make git run a program: each repository's hooks and config, never writable from the sandbox. */
  protected: string[];
}

/**
 * The git folders of the repositories at `roots`. A linked worktree keeps its index and HEAD under the main
 * checkout's `.git/worktrees/<name>`, and its refs and objects in the main `.git`, so without these a commit in
 * a worktree session fails. Read from the `.git` file and `commondir` rather than by running git, which is
 * per command and would let a repository's config run a program before the sandbox exists.
 */
export async function gitDirectories(roots: readonly string[]): Promise<GitDirectories> {
  const writable = new Set<string>();
  const guarded = new Set<string>();
  for (const root of roots) {
    const located = await gitDirectoryOf(root);
    if (!located) continue;
    for (const folder of new Set([located.gitDirectory, located.commonDirectory])) {
      if (!roots.some(granted => isInside(granted, folder))) writable.add(folder);
      guarded.add(join(folder, 'config'));
      guarded.add(join(folder, 'config.worktree'));
      guarded.add(join(folder, 'commondir'));
    }
    guarded.add(join(located.commonDirectory, 'hooks'));
  }
  return { writable: [...writable], protected: [...guarded] };
}

type LocatedGit = { gitDirectory: string; commonDirectory: string };

/** The repository holding `root`, found as git discovery does: the nearest `.git` at or above it. */
async function gitDirectoryOf(root: string): Promise<LocatedGit | null> {
  for (let folder = root; ; folder = dirname(folder)) {
    const located = await gitDirectoryAt(folder);
    if (located) return located;
    if (dirname(folder) === folder) return null;
  }
}

async function gitDirectoryAt(folder: string): Promise<LocatedGit | null> {
  const dotGit = join(folder, '.git');
  let pointer: string;
  try {
    if ((await stat(dotGit)).isDirectory()) return { gitDirectory: dotGit, commonDirectory: dotGit };
    pointer = await readFile(dotGit, 'utf8');
  } catch {
    return null;
  }
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
  if (!named) return null;
  const gitDirectory = resolve(folder, named);
  let common = gitDirectory;
  try {
    common = resolve(gitDirectory, (await readFile(join(gitDirectory, 'commondir'), 'utf8')).trim());
  } catch {
    // A separate git dir (`git init --separate-git-dir`) has no commondir: it is its own common folder.
  }
  return { gitDirectory, commonDirectory: common };
}

function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  for (let folder = dirname(path); dirname(folder) !== folder; folder = dirname(folder)) ancestors.push(folder);
  return ancestors;
}

function isInside(parent: string, child: string): boolean {
  const offset = relative(parent, child);
  return offset === '' || (!offset.startsWith('..') && !isAbsolute(offset));
}
