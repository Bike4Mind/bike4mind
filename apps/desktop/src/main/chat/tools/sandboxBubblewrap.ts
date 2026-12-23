import { spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';

/**
 * The Linux launcher of the shell sandbox (docs/sandbox-network-design.md section 8): bubblewrap mounts the whole
 * file system read-only, binds the granted folders writable, and covers the protected places. A command that may
 * use the network runs in its own network namespace, whose only way out is a Unix socket bridged to the proxy
 * (sandboxBridge.ts), so the proxy and the allowlist are the ones macOS uses.
 */

const SYSTEM_DIRECTORIES = ['/usr/bin', '/usr/local/bin', '/bin', '/run/current-system/sw/bin'];

/** Where the bridge socket appears inside the sandbox: a path in the sandbox's own `/tmp`, never shadowed by a host mount. */
export const PROXY_SOCKET_IN_SANDBOX = '/tmp/b4m-proxy.sock';

/**
 * Sockets that start a program outside the sandbox, run one as root, or fetch over the network for their client: the
 * Linux counterpart of the profile's launchd, Apple events and Nix daemon denials. A pathname socket stays connectable
 * through a read-only mount, so each is hidden by name. Paths with `~/` are under the home folder.
 */
const ESCAPE_SOCKET_PLACES = [
  '/run/docker.sock',
  '/run/podman',
  '/run/containerd',
  '/run/dbus',
  '/run/user',
  '/run/systemd/private',
  '/run/snapd.socket',
  '/run/snapd-snap.socket',
  '/run/libvirt',
  '/run/screen',
  '/var/snap/lxd',
  '/var/lib/lxd',
  '/var/lib/incus',
  '/nix/var/nix/daemon-socket',
  '~/.docker/run',
  '~/.docker/desktop',
  '~/.colima',
  '~/.rd',
];

/** `ESCAPE_SOCKET_PLACES` with `~` expanded, and the varlink sockets systemd services listen on. */
export function escapeSocketPlaces(): string[] {
  const home = homedir();
  const varlink = (() => {
    try {
      return readdirSync('/run/systemd')
        .filter(name => name.startsWith('io.systemd.'))
        .map(name => join('/run/systemd', name));
    } catch {
      return [];
    }
  })();
  return [
    ...ESCAPE_SOCKET_PLACES.map(place => (place.startsWith('~/') ? join(home, place.slice(2)) : place)),
    ...varlink,
  ];
}

/** The first executable called `name` in the fixed system folders, then on `PATH`: a GUI launch has a short PATH. */
export function findExecutable(name: string, directories: readonly string[]): string | null {
  const searched = [...directories, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)];
  for (const directory of searched) {
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

let probed: { path: string | null } | undefined;
/** After a probe that timed out: no new probe before this time, so a loaded machine is not stalled on every call. */
let retryProbeAfter = 0;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_RETRY_MS = 30_000;

/** What any shell command needs of the device nodes: a readable and a writable one. */
const PROBE_COMMAND = [
  'bash',
  '-c',
  'head -c 1 /dev/zero >/dev/null && head -c 1 /dev/urandom >/dev/null && : >/dev/null',
];

/**
 * The flags each route runs with: the isolated one (full sandbox) and the host one (protected-paths guard). A kernel
 * or policy that refuses unprivileged user namespaces installs the program all the same, and one that refuses to hand
 * out device nodes starts it but fails ordinary commands (`head -c 5 /dev/zero`), so the probe runs a command under each
 * route rather than just starting bwrap.
 */
const PROBE_ROUTES: readonly (readonly string[])[] = [
  [
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--unshare-net',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  ],
  ['--die-with-parent', '--dev-bind', '/', '/'],
];

/**
 * bwrap, when it is installed and a command can run under both routes (see `PROBE_ROUTES`). A missing or refused
 * bwrap is remembered for the life of the process; a probe that timed out is not, and is tried again after a pause.
 */
export function bubblewrapPath(): string | null {
  if (probed) return probed.path;
  if (Date.now() < retryProbeAfter) return null;
  const path = findExecutable('bwrap', SYSTEM_DIRECTORIES);
  if (path === null) {
    probed = { path: null };
    return null;
  }
  for (const route of PROBE_ROUTES) {
    const result = spawnSync(path, [...route, ...PROBE_COMMAND], {
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
    });
    if (result.status === 0) continue;
    const timedOut = result.error !== undefined && 'code' in result.error && result.error.code === 'ETIMEDOUT';
    const detail = timedOut
      ? 'timed out'
      : (result.stderr ?? '').trim().split('\n')[0] || `exit status ${String(result.status)}`;
    console.warn(
      `SANDBOX: bubblewrap did not run a test command under the ${route.includes('--unshare-net') ? 'isolated' : 'protected-paths'} flags (${detail}), so the Linux sandbox is off${timedOut ? ' for now' : ' until Desktop restarts'}`
    );
    if (timedOut) retryProbeAfter = Date.now() + PROBE_RETRY_MS;
    else probed = { path: null };
    return null;
  }
  probed = { path };
  return path;
}

/** Forgets the probe, for tests. */
export function resetBubblewrapProbe(): void {
  probed = undefined;
  retryProbeAfter = 0;
}

/** The program that relays the sandbox's loopback to the bridge socket; without it a command cannot reach the proxy. */
export function socatPath(): string | null {
  return findExecutable('socat', SYSTEM_DIRECTORIES);
}

export type BubblewrapPlan = {
  command: string;
  /** `read-only`: nothing is writable but `writable` and the private `/tmp`. `writable`: the whole file system is. */
  base: 'read-only' | 'writable';
  /** Own network, pid, ipc and uts namespaces and a private `/tmp`; false shares the host's, as an unconfined command would. */
  isolated: boolean;
  /** Folders bound read-write on top of a read-only base. */
  writable: readonly string[];
  /** Folders bound read-write after the read-only and hidden places, so one can be reopened inside a read-only parent. */
  writableOver?: readonly string[];
  /**
   * Files and folders inside a writable folder that are bound onto themselves. Renaming or removing a mount point
   * fails with EBUSY, so a folder whose contents are protected cannot be moved aside and recreated empty. Renaming
   * its parent does not fail, which is why the folder itself must be a mount point. The builder also pins the
   * folders above every protected place for the same reason (`renamableAncestors`).
   */
  pinned?: readonly string[];
  /** Files and folders bound read-only, whatever is writable around them. */
  readOnly: readonly string[];
  /** Folders emptied and files replaced by an empty file, so they can neither be read nor written. */
  hidden: readonly string[];
  /** With `isolated`: the host's bridge socket and the proxy port the sandbox's loopback answers on. */
  bridge?: { socketPath: string; port: number };
};

/**
 * Listens on the sandbox's own loopback at the proxy's port, so the proxy variables work unchanged, and forwards to the
 * mounted socket. The command runs as "$1" once the relay accepts connections.
 */
function relayScript(port: number): string {
  return [
    `socat TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${PROXY_SOCKET_IN_SANDBOX} </dev/null >/dev/null 2>&1 &`,
    'attempts=0',
    `until (: </dev/tcp/127.0.0.1/${port}) 2>/dev/null; do`,
    '  attempts=$((attempts + 1))',
    `  if [ "$attempts" -ge 100 ]; then echo 'sandbox: network relay failed to start' >&2; exit 1; fi`,
    '  sleep 0.05',
    'done',
    'exec bash -c "$1"',
  ].join('\n');
}

type Mounted = { path: string; directory: boolean };

/** `path` resolved and typed, or null when nothing is there (bwrap cannot mount over a missing path on a read-only base). */
function mountable(path: string): Mounted | null {
  try {
    const real = realpathSync(path);
    return { path: real, directory: statSync(real).isDirectory() };
  } catch {
    return null;
  }
}

const depth = (path: string): number => path.split(sep).length;

/** Whether this process may rename or remove `folder`: it needs write access to the folder that holds it. */
function renamable(folder: string): boolean {
  try {
    accessSync(dirname(folder), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The folders above each of `places` that a command could rename, so the place travels with it and a fresh, unprotected
 * one is made where it was. A rename of a mount point fails, so each such folder is bound onto itself. On a read-only
 * base only the folders inside a writable one can be renamed; the writable folder itself is a mount point already.
 */
function renamableAncestors(
  places: readonly string[],
  writable: readonly Mounted[],
  base: BubblewrapPlan['base']
): string[] {
  const found = new Set<string>();
  const protectedPlaces = new Set(places);
  for (const place of places) {
    for (let folder = dirname(place); folder !== dirname(folder); folder = dirname(folder)) {
      if (base === 'read-only') {
        const root = writable.find(candidate => within(candidate.path, folder));
        if (!root || root.path === folder) break;
      }
      if (found.has(folder)) break;
      if (!protectedPlaces.has(folder) && renamable(folder)) found.add(folder);
    }
  }
  return [...found];
}

const within = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

function unique(mounts: readonly (Mounted | null)[]): Mounted[] {
  const seen = new Map<string, Mounted>();
  for (const mount of mounts) if (mount && !seen.has(mount.path)) seen.set(mount.path, mount);
  return [...seen.values()].sort((a, b) => depth(a.path) - depth(b.path));
}

/**
 * The bwrap arguments for `plan`. Mounts apply in order and a later one covers an earlier, so the parents come first:
 * the base, the private `/tmp`, the writable folders, then the read-only and hidden places, each shallowest first.
 */
export function bubblewrapArgs(plan: BubblewrapPlan): string[] {
  // `--bind` mounts every device node `nodev`, so a command could not open /dev/zero; `--dev-bind` keeps them usable.
  const args = ['--die-with-parent', plan.base === 'writable' ? '--dev-bind' : '--ro-bind', '/', '/'];
  if (plan.isolated) {
    args.push(
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--unshare-cgroup-try',
      '--unshare-net',
      '--dev',
      '/dev',
      '--proc',
      '/proc'
    );
    for (const temp of new Set(['/tmp', mountable(tmpdir())?.path ?? '/tmp'])) {
      if (temp !== '/') args.push('--tmpfs', temp);
    }
  }

  const writable =
    plan.base === 'read-only' ? unique(plan.writable.map(mountable)).filter(mount => mount.directory) : [];
  for (const { path } of writable) args.push('--bind', path, path);
  const hidden = unique(plan.hidden.map(mountable));
  const readOnlyPlaces = unique(plan.readOnly.map(mountable));
  const pinnedPlaces = unique((plan.pinned ?? []).map(mountable));
  const ancestors = renamableAncestors(
    [...pinnedPlaces, ...readOnlyPlaces, ...hidden].map(mount => mount.path),
    writable,
    plan.base
  );
  for (const { path } of unique([...pinnedPlaces, ...ancestors.map(mountable)])) {
    if (plan.base === 'read-only' && !writable.some(root => within(root.path, path))) continue;
    args.push('--bind', path, path);
  }

  const hiddenFolders = hidden.filter(mount => mount.directory).map(mount => mount.path);
  for (const { path } of readOnlyPlaces) {
    // On a read-only base a place outside the writable folders is already read-only.
    if (plan.base === 'read-only' && !writable.some(root => within(root.path, path))) continue;
    if (hidden.some(mount => mount.path === path) || hiddenFolders.some(folder => within(folder, path))) continue;
    args.push('--ro-bind', path, path);
  }
  for (const { path, directory } of hidden) {
    // Already gone with the folder; mounting over it would put an empty file there instead.
    if (hiddenFolders.some(folder => folder !== path && within(folder, path))) continue;
    if (directory) args.push('--tmpfs', path);
    else args.push('--ro-bind', '/dev/null', path);
  }

  for (const { path, directory } of unique((plan.writableOver ?? []).map(mountable))) {
    if (directory) args.push('--bind', path, path);
  }

  if (plan.isolated) {
    for (const { path, directory } of unique(escapeSocketPlaces().map(mountable))) {
      if (directory) args.push('--tmpfs', path);
      else args.push('--ro-bind', '/dev/null', path);
    }
    if (plan.bridge) args.push('--ro-bind', plan.bridge.socketPath, PROXY_SOCKET_IN_SANDBOX);
  }

  if (plan.isolated && plan.bridge) args.push('bash', '-c', relayScript(plan.bridge.port), 'b4m-sandbox', plan.command);
  else args.push('bash', '-c', plan.command);
  return args;
}
