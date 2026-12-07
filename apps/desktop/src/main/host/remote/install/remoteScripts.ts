import { HOST_EXIT_CODES } from '../../../../host/headless/exitCodes';
import { CURRENT_FILE } from '../../local/localHostPaths';
import { isHostVersion } from './hostArtifact';

/*
 * The scripts Desktop runs on a remote machine, each sent on stdin to `ssh <alias> -- sh -s`.
 * POSIX sh only. Everything in them is fixed text except values each checked against a strict
 * pattern before it is placed in the script: the version and sha256 (from Desktop's own manifest),
 * the Node runtime's version (from node-runtime.json), and a lock token Desktop generates; and the
 * upload, checked to be base64 lines. Nothing the machine reports reaches a script or a command line.
 *
 * Layout under ~/.b4m/host (the daemon's data directory too, see host/headless/cli.ts):
 *   runtime/<nodeVersion>/   the pinned Node runtime every script and the launcher run on; see
 *                            runtimeInstallScript.ts, which puts it there
 *   versions/<version>/      one complete, verified build each
 *   versions/<version>.tmp/  an install in progress; removed by the next install
 *   bin/b4m-host             the launcher REMOTE_CONNECT_COMMAND (sshCommand.ts) runs
 *   install.lock             a symlink to `<token>-<epoch seconds>`; one install at a time
 *   install.lock.<token>     an abandoned lock being cleared; swept once older than the stale age
 */

const TOKEN_PATTERN = /^[0-9a-f]{16,64}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** A Node runtime version as node-runtime.json pins it and the runtime directory is named. */
const NODE_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;

export const isNodeRuntimeVersion = (value: string): boolean => NODE_VERSION_PATTERN.test(value);

/** A checked value as a single-quoted shell word; throws for anything the pattern does not accept. */
export function quoted(value: string, valid: (value: string) => boolean, what: string): string {
  return `'${checked(value, valid, what)}'`;
}

/** A checked value as it is, for a pattern that admits no shell metacharacter; throws otherwise. */
export function checked(value: string, valid: (value: string) => boolean, what: string): string {
  if (!valid(value)) throw new Error(`Refusing to place ${what} ${JSON.stringify(value)} in a remote script`);
  return value;
}

export const isToken = (value: string): boolean => TOKEN_PATTERN.test(value);
export const isSha256 = (value: string): boolean => SHA256_PATTERN.test(value);

/**
 * The pinned runtime's node, as the launcher and the install scripts name it. PROBE_SCRIPT reads
 * this exact line back out of a launcher to report which runtime it runs on, so the two must stay
 * in step.
 */
const runtimeNodeLine = (nodeVersion: string): string =>
  `node="$HOME/.b4m/host/runtime/${checked(nodeVersion, isNodeRuntimeVersion, 'the Node runtime version')}/bin/node"`;

/** Seconds after which another installer's lock counts as abandoned. */
export const INSTALL_LOCK_STALE_SECONDS = 600;
/** Seconds an install waits for another install's live lock before giving up. */
export const INSTALL_LOCK_WAIT_SECONDS = 120;

/** Prefix of every line the probe reports on stdout. */
export const PROBE_PREFIX = 'b4m-probe';
/** Prefix of the install script's phase and error lines on stdout. */
export const INSTALL_PREFIX = 'b4m-install';
/** Prefix of the uninstall script's phase and error lines on stdout. */
export const UNINSTALL_PREFIX = 'b4m-uninstall';
/** Seconds the uninstall waits for a daemon it signalled to exit. */
export const UNINSTALL_KILL_WAIT_SECONDS = 15;

/**
 * Prints the version of the daemon recorded in the lock file named by its argument, if that
 * process is alive; nothing otherwise. Deliberately looser than the daemon's own check (which also
 * asks the socket): a version kept by mistake costs disk space, one pruned by mistake breaks a
 * running daemon. No single quote inside: the scripts embed it in single quotes.
 */
const RUNNING_DAEMON_JS = [
  'try {',
  '  const lock = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));',
  '  let alive = true;',
  '  try { process.kill(lock.pid, 0); } catch (error) { alive = error.code === "EPERM"; }',
  '  if (alive && typeof lock.version === "string") process.stdout.write(lock.version);',
  '} catch {}',
].join(' ');

/**
 * Reads the base64 upload on stdin, checks it against the sha256 in argv[1], and writes the
 * ungzipped tar to argv[2]. Writes nothing for an upload that arrived damaged.
 */
const DECODE_UPLOAD_JS = [
  'const chunks = [];',
  'process.stdin.on("data", chunk => chunks.push(chunk));',
  'process.stdin.on("end", () => {',
  '  const gzipped = Buffer.from(Buffer.concat(chunks).toString("latin1"), "base64");',
  '  const sha256 = require("crypto").createHash("sha256").update(gzipped).digest("hex");',
  '  if (sha256 !== process.argv[1]) {',
  '    process.stderr.write("the upload arrived damaged (sha256 " + sha256 + ")\\n");',
  '    process.exit(3);',
  '  }',
  '  require("fs").writeFileSync(process.argv[2], require("zlib").gunzipSync(gzipped), { mode: 0o600 });',
  '});',
].join(' ');

/**
 * Reports what the installer needs to know, one `b4m-probe <key> <value>` line each, ending with
 * `end`. Needs no Node.js of its own: `tar`, `gzip` and a SHA-256 tool (`sha`) are what installing
 * the pinned runtime takes, `libc` tells glibc from musl on Linux (`na` elsewhere), `freeKb` is the
 * free space where `~/.b4m` lives, and each `runtime` line names an installed runtime whose node
 * reports its own version. `launcherNode` is the node the launcher names: `pinned:<version>`, or
 * `system` for one an older Desktop wrote with the machine's own Node.js. The launcher's own
 * `version` tells whether the active install still works; its exit code says why not. The daemon's
 * version is read with the launcher's node (the one the daemon runs on), else with an installed
 * runtime, else reported as `unknown`.
 */
export const PROBE_SCRIPT = `set -eu
H="$HOME/.b4m/host"
L="$H/bin/b4m-host"
say() { printf '${PROBE_PREFIX} %s %s\\n' "$1" "$2"; }
has() { command -v "$1" >/dev/null 2>&1; }
say format 2
os=$(uname -s)
say os "$os"
say arch "$(uname -m)"
if has tar; then say tar yes; else say tar no; fi
if has gzip; then say gzip yes; else say gzip no; fi
if has sha256sum; then say sha sha256sum
elif has shasum; then say sha shasum
elif has openssl; then say sha openssl
else say sha none
fi
if [ "$os" = Linux ]; then
  libc=unknown
  if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then libc=glibc
  else
    for loader in /lib/ld-musl-*; do
      if [ -e "$loader" ]; then libc=musl; fi
    done
  fi
  say libc "$libc"
else
  say libc na
fi
where=$HOME
for candidate in "$H" "$HOME/.b4m"; do
  if [ -d "$candidate" ]; then where=$candidate; break; fi
done
free=$(df -Pk "$where" 2>/dev/null | tail -n 1 | { read -r _ _ _ available _ && printf '%s' "$available"; } || true)
case $free in ''|*[!0-9]*) say freeKb unknown ;; *) say freeKb "$free" ;; esac
runtime=''
if [ -d "$H/runtime" ]; then
  for d in "$H/runtime"/*; do
    name=\${d##*/}
    case $name in ''|*[!0-9.]*) continue ;; esac
    if [ -x "$d/bin/node" ] && [ "$("$d/bin/node" --version </dev/null 2>/dev/null || true)" = "v$name" ]; then
      say runtime "$name"
      runtime="$d/bin/node"
    fi
  done
fi
if [ -d "$H/versions" ]; then
  for d in "$H/versions"/*; do
    if [ -d "$d" ]; then say installed "\${d##*/}"; fi
  done
fi
reader=$runtime
if [ -e "$L" ]; then
  pinned=$(sed -n 's|^node="\\$HOME/\\.b4m/host/runtime/\\([0-9][0-9.]*\\)/bin/node"$|\\1|p' "$L" 2>/dev/null | head -n 1 || true)
  system=$(sed -n "s|^node='\\\\(/.*\\\\)'\\$|\\\\1|p" "$L" 2>/dev/null | head -n 1 || true)
  if [ -n "$pinned" ]; then
    say launcherNode "pinned:$pinned"
    if [ -x "$H/runtime/$pinned/bin/node" ]; then reader="$H/runtime/$pinned/bin/node"; fi
  else
    say launcherNode system
    if [ -n "$system" ] && [ -x "$system" ]; then reader=$system; fi
  fi
  set +e
  active=$("$L" version </dev/null 2>/dev/null)
  code=$?
  set -e
  say launcherExit "$code"
  say active "$(printf '%s' "$active" | head -n 1)"
else
  say launcherNode absent
fi
if [ -f "$H/host.lock" ]; then
  if [ -n "$reader" ]; then
    say daemon "$("$reader" -e '${RUNNING_DAEMON_JS}' "$H/host.lock" </dev/null 2>/dev/null || true)"
  else
    say daemon unknown
  fi
fi
say end 1
`;

/** Stops the daemon, if one runs, through the active launcher. */
export const STOP_DAEMON_SCRIPT = `set -eu
L="$HOME/.b4m/host/bin/b4m-host"
if [ -x "$L" ]; then exec "$L" stop </dev/null; fi
`;

/**
 * The launcher: runs one installed build on the pinned Node runtime. It never uses the machine's own
 * Node.js; with the runtime gone it exits with `nodeMissing`, which Desktop answers with a
 * reinstall.
 */
export function launcherScript(version: string, nodeVersion: string): string {
  const v = quoted(version, isHostVersion, 'the version');
  return `#!/bin/sh
# Written by Bike4Mind Desktop; every install replaces it.
${runtimeNodeLine(nodeVersion)}
if [ ! -x "$node" ]; then
  echo "b4m-host: the Node runtime is missing from $node; reinstall the host program from Bike4Mind Desktop" >&2
  exit ${HOST_EXIT_CODES.nodeMissing}
fi
exec "$node" "$HOME/.b4m/host/versions/"${v}"/b4m-host.cjs" "$@"
`;
}

type LockInput = {
  /** Names this run's lock; random, generated by Desktop. */
  token: string;
  /** Default INSTALL_LOCK_WAIT_SECONDS. */
  lockWaitSeconds?: number;
};

type LockedScriptInput = LockInput & {
  version: string;
  /** The pinned Node runtime's version; runtimeInstallScript has put it on the machine. */
  nodeVersion: string;
};

export type InstallScriptInput = LockedScriptInput & {
  sha256: string;
  /** The gzipped tarball, base64 in lines no longer than 76 characters. */
  payloadLines: readonly string[];
  /** False to leave the version unpacked beside the active one, for activateScript to switch to. Default true. */
  activate?: boolean;
};

export type ActivateScriptInput = LockedScriptInput;

export type PruneScriptInput = LockedScriptInput;

export type UninstallScriptInput = LockInput;

const PAYLOAD_END = 'B4M_PAYLOAD_END';
const LAUNCHER_END = 'B4M_LAUNCHER_END';

/** What one kind of locked script adds to lockHead. */
type LockHeadParts = {
  /** Prefix of its phase and error lines. */
  prefix: string;
  /** What its stderr messages say it is doing. */
  action: string;
  /** Variable assignments, after H, TOKEN and LOCK. */
  vars: string;
  /** Runs before the lock is taken, with phase and fail defined. */
  setup: string;
  /** Runs once the lock is held. */
  held?: string;
  /** Runs on exit while this run still holds the lock, before releasing it. */
  cleanup: string;
};

/**
 * Takes the install lock (waiting for a live one, clearing an abandoned one) and releases it on any
 * exit, after `cleanup`. Also sweeps abandoned locks another run was clearing.
 */
function lockHead(input: LockInput, parts: LockHeadParts): string {
  const wait = input.lockWaitSeconds ?? INSTALL_LOCK_WAIT_SECONDS;
  if (!Number.isInteger(wait) || wait < 0) throw new Error(`Not a lock wait: ${wait}`);
  return `set -eu
umask 077
H="$HOME/.b4m/host"
TOKEN=${quoted(input.token, isToken, 'the lock token')}
LOCK="$H/install.lock"
${parts.vars}phase() { printf '${parts.prefix} phase %s\\n' "$1"; }
fail() { printf '${parts.prefix} error %s\\n' "$1"; printf 'b4m-host ${parts.action}: %s\\n' "$2" >&2; exit 1; }
${parts.setup}chmod 700 "$H"
taken=''
release() {
  if [ -n "$taken" ] && [ "$(readlink "$LOCK" 2>/dev/null || true)" = "$taken" ]; then
${parts.cleanup}    rm -f "$LOCK"
  fi
  taken=''
}
trap release EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
waited=0
while :; do
  stamp="$TOKEN-$(date +%s)"
  if ln -s "$stamp" "$LOCK" 2>/dev/null; then taken=$stamp; break; fi
  # An uninstall that held the lock removed $H; start over as if this run had just begun.
  if [ ! -d "$H" ]; then
${parts.setup}    chmod 700 "$H"
    continue
  fi
  # Only a symlink is this script's lock: Desktop's own local lock is a regular file
  # (local/installLock.ts) and is waited for, never cleared from here.
  if [ -L "$LOCK" ]; then
    owner=$(readlink "$LOCK" 2>/dev/null || true)
    since=\${owner##*-}
    case $since in ''|*[!0-9]*) since=0 ;; esac
    if [ $(( $(date +%s) - since )) -gt ${INSTALL_LOCK_STALE_SECONDS} ]; then
      # Moved aside under this run's own name first, so two runs clearing one abandoned lock
      # cannot both remove it; a lock that turns out fresh is put back.
      if mv "$LOCK" "$LOCK.$TOKEN" 2>/dev/null; then
        moved=$(readlink "$LOCK.$TOKEN" 2>/dev/null || true)
        if [ "$moved" != "$owner" ]; then ln -s "$moved" "$LOCK" 2>/dev/null || true; fi
        rm -f "$LOCK.$TOKEN"
      fi
      continue
    fi
  fi
  if [ "$waited" -ge ${wait} ]; then
    fail busy "another install to this machine has held its lock for over ${wait} seconds"
  fi
  sleep 1
  waited=$((waited + 1))
done
${parts.held ?? ''}for aside in "$LOCK".*; do
  if [ -L "$aside" ]; then
    since=$(readlink "$aside" 2>/dev/null || true)
    since=\${since##*-}
    case $since in ''|*[!0-9]*) since=0 ;; esac
    if [ $(( $(date +%s) - since )) -gt ${INSTALL_LOCK_STALE_SECONDS} ]; then rm -f "$aside"; fi
  fi
done
`;
}

/**
 * The head of every script that works on one version, everything before the upload: lockHead, plus
 * removing this run's unfinished files on exit and what a run killed before its trap ran left
 * behind.
 */
function lockedHead(input: LockedScriptInput, options: { recreate: boolean } = { recreate: true }): string {
  const recreate = `if [ ! -x "$NODE" ]; then fail runtimeMissing "the Node runtime is not installed at $NODE"; fi
mkdir -p "$H/versions" "$H/bin"
`;
  const pruneGone = 'if [ ! -d "$H/versions" ] || [ ! -x "$NODE" ]; then { phase installed; exit 0; }; fi\n';
  return `${lockHead(input, {
    prefix: INSTALL_PREFIX,
    action: 'install',
    vars: `V=${quoted(input.version, isHostVersion, 'the version')}
NV=${quoted(input.nodeVersion, isNodeRuntimeVersion, 'the Node runtime version')}
${runtimeNodeLine(input.nodeVersion).replace('node=', 'NODE=')}
T="$H/versions/$V.tmp"
`,
    // The prune runs after an update's result and must not rebuild a host dir an uninstall removed.
    // Without the runtime it cannot tell which version a daemon runs, so it prunes nothing.
    setup: options.recreate ? recreate : pruneGone,
    // An uninstall (taking the runtime with it) or a prune of another Desktop's runtime can land
    // between this run taking the lock and its predecessor releasing it.
    held: options.recreate ? recreate : pruneGone,
    cleanup: '    rm -rf "$T" "$T.tar" "$H/bin/b4m-host.$TOKEN.tmp"\n',
  })}for leftover in "$H/versions"/*.tmp "$H/versions"/*.tmp.tar "$H/bin"/b4m-host.*.tmp; do
  if [ -e "$leftover" ]; then rm -rf "$leftover"; fi
done
`;
}

/**
 * Installs one version: unpacks the upload into `<version>.tmp`, checks that the build there
 * reports the expected version, renames it into place, then (unless `activate` is false) replaces
 * the launcher (written beside it and renamed, so a connect never runs half a launcher) and prunes
 * every other version except the running daemon's. Prints `b4m-install phase <name>` as it moves
 * on, and `b4m-install error <code>` before failing for a reason of its own. Re-running it after
 * any interruption converges: a version already in place and working is kept instead of unpacked
 * again.
 *
 * The upload is a here-document inside the `if`, so the shell has read all of it before running
 * any of that block: an upload cut short is a syntax error that runs nothing, and the lock and the
 * leftovers are cleared by the trap now and by the next install.
 */
export function installScript(input: InstallScriptInput): string {
  for (const line of input.payloadLines) {
    if (!/^[A-Za-z0-9+/=]{1,76}$/.test(line))
      throw new Error('The upload must be base64 lines of at most 76 characters');
  }
  const sha = quoted(input.sha256, isSha256, 'the sha256');
  return `${lockedHead(input)}SHA=${sha}
if [ "$("$NODE" "$H/versions/$V/b4m-host.cjs" version </dev/null 2>/dev/null || true)" != "$V" ]; then
  mkdir "$T"
  "$NODE" -e '${DECODE_UPLOAD_JS}' "$SHA" "$T.tar" <<'${PAYLOAD_END}'
${input.payloadLines.join('\n')}
${PAYLOAD_END}
  phase verifying
  tar -xf "$T.tar" -C "$T"
  rm -f "$T.tar"
  reported=$("$NODE" "$T/b4m-host.cjs" version </dev/null 2>&1 | head -n 1 || true)
  if [ "$reported" != "$V" ]; then fail verify "the uploaded build reports version '$reported', not $V"; fi
  rm -rf "$H/versions/$V"
  mv "$T" "$H/versions/$V"
else
  phase verifying
fi
${input.activate === false ? '' : activation(input)}phase installed
`;
}

/**
 * Makes an installed version the active one (see installScript); fails with `b4m-install error
 * verify` when that version is missing or does not run.
 */
export function activateScript(input: ActivateScriptInput): string {
  return `${lockedHead(input)}if [ "$("$NODE" "$H/versions/$V/b4m-host.cjs" version </dev/null 2>/dev/null || true)" != "$V" ]; then
  fail verify "version $V is not installed"
fi
${activation(input)}phase installed
`;
}

/**
 * Prunes every version but V and any running daemon's, and every Node runtime but NV and that
 * daemon's, for after an update has activated V and stopped the old daemon (activation kept that
 * daemon's version while it ran). Prunes only while the current launcher runs on NV and still
 * successfully reports V: a delayed cleanup must not remove a newer build or the runtime it runs on.
 */
export function pruneScript(input: PruneScriptInput): string {
  return `${lockedHead(input, { recreate: false })}if [ -d "$H/versions/$V" ] &&
  grep -Fqx '${runtimeNodeLine(input.nodeVersion)}' "$H/bin/b4m-host" 2>/dev/null &&
  active=$("$H/bin/b4m-host" version </dev/null 2>/dev/null) &&
  [ "$active" = "$V" ]; then
${pruneFragment()}fi
phase installed
`;
}

/** Replaces the launcher, then prunes as pruneFragment does. */
function activation(input: LockedScriptInput): string {
  return `phase activating
cat > "$H/bin/b4m-host.$TOKEN.tmp" <<'${LAUNCHER_END}'
${launcherScript(input.version, input.nodeVersion)}${LAUNCHER_END}
chmod 755 "$H/bin/b4m-host.$TOKEN.tmp"
mv -f "$H/bin/b4m-host.$TOKEN.tmp" "$H/bin/b4m-host"
${pruneFragment()}`;
}

/**
 * Removes every version but V and the one the running daemon (per host.lock) was started from, and
 * every Node runtime but NV and the one that daemon runs on (its command line names it). A daemon
 * whose command line cannot be read keeps every runtime. Another run's `.upload`/`.tmp` under
 * runtime/ is left to runtimeInstallScript.
 */
function pruneFragment(): string {
  return `running=$("$NODE" -e '${RUNNING_DAEMON_JS}' "$H/host.lock" </dev/null 2>/dev/null || true)
for d in "$H/versions"/*; do
  if [ ! -d "$d" ]; then continue; fi
  name=\${d##*/}
  if [ "$name" = "$V" ] || [ "$name" = "$running" ]; then continue; fi
  rm -rf "$d"
done
if [ -d "$H/runtime" ]; then
  daemon_runtime=''
  if [ -n "$running" ]; then
    pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$H/host.lock" 2>/dev/null | head -n 1 || true)
    args=''
    if [ -n "$pid" ]; then
      args=$(ps -p "$pid" -o args= 2>/dev/null || tr '\\000' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)
    fi
    # The daemon's execPath is symlink-resolved, so a symlinked home shows up under its physical path.
    HP=$(cd "$H" 2>/dev/null && pwd -P || true)
    case $args in
      "$H/runtime/"*) daemon_runtime=\${args#"$H/runtime/"}; daemon_runtime=\${daemon_runtime%%/*} ;;
      "$HP/runtime/"*) daemon_runtime=\${args#"$HP/runtime/"}; daemon_runtime=\${daemon_runtime%%/*} ;;
      # A system Node.js an older launcher named.
      /*) ;;
      *) daemon_runtime='*' ;;
    esac
  fi
  if [ "$daemon_runtime" != '*' ]; then
    for d in "$H/runtime"/*; do
      name=\${d##*/}
      case $name in ''|*[!0-9.]*) continue ;; esac
      if [ "$name" = "$NV" ] || [ "$name" = "$daemon_runtime" ]; then continue; fi
      rm -rf "$d"
    done
  fi
fi
`;
}

// Checked again once the lock is held: a local Desktop's first install writes current.json last,
// under its own lock, so the first check can run before the pointer exists.
const SHARED_LAYOUT_CHECK = `if [ -e "$H/${CURRENT_FILE}" ]; then
  fail shared "$H holds the host program a Bike4Mind Desktop on this machine runs; uninstall it from there"
fi
`;

/**
 * Removes the host program and its data: stops the daemon (through the launcher, then by signal if
 * host.lock still names a live b4m-host process), signs it out, deletes everything under ~/.b4m/host
 * (the Node runtime included) and the directory itself. Prints `b4m-uninstall phase <stopping|removing|removed>`, and `error
 * <busy|shared|running>` before failing. Refuses a directory holding the local Desktop layout
 * (localHostPaths.ts), which an alias to this same machine and user would otherwise wipe.
 */
export function uninstallScript(input: UninstallScriptInput): string {
  return `${lockHead(input, {
    prefix: UNINSTALL_PREFIX,
    action: 'uninstall',
    vars: 'L="$H/bin/b4m-host"\n',
    setup: `if [ ! -d "$H" ]; then phase removed; exit 0; fi
${SHARED_LAYOUT_CHECK}`,
    cleanup: '',
  })}${SHARED_LAYOUT_CHECK}phase stopping
if [ -x "$L" ]; then
  "$L" stop </dev/null >/dev/null 2>&1 || true
  # Older builds have no sign-out and exit with a usage error; the files go either way.
  "$L" sign-out </dev/null >/dev/null 2>&1 || true
fi
pid=''
if [ -f "$H/host.lock" ]; then
  pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$H/host.lock" | head -n 1)
fi
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  # BusyBox ps has no -p; /proc names the process there.
  args=$(ps -p "$pid" -o args= 2>/dev/null || tr '\\000' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)
  case $args in
    # Empty also when the pid exited after kill -0; only a process still alive is a refusal.
    '') if kill -0 "$pid" 2>/dev/null; then fail running "could not tell whether pid $pid in host.lock is the host daemon"; fi ;;
    *" $H/versions/"*"/b4m-host.cjs daemon"|*" $H/versions/"*"/b4m-host.cjs daemon "*)
      # Only the installed Node entrypoint in daemon mode may be signalled.
      node_command=\${args%%" $H/versions/"*}
      case \${node_command##*/} in
        node|nodejs|node-*|node[0-9]*) if [ ! -x "$node_command" ]; then fail running "could not identify the daemon executable"; fi ;;
        *) fail running "could not identify the daemon executable" ;;
      esac
      kill -TERM "$pid" 2>/dev/null || true
      waited=0
      while kill -0 "$pid" 2>/dev/null; do
        if [ "$waited" -ge ${UNINSTALL_KILL_WAIT_SECONDS} ]; then
          fail running "the host daemon (pid $pid) did not exit"
        fi
        sleep 1
        waited=$((waited + 1))
      done
      ;;
  esac
fi
phase removing
for entry in "$H"/* "$H"/.[!.]* "$H"/..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  if [ "$entry" = "$LOCK" ]; then continue; fi
  rm -rf "$entry"
done
rm -f "$LOCK"
taken=''
rmdir "$H" 2>/dev/null || true
rmdir "$HOME/.b4m" 2>/dev/null || true
phase removed
`;
}
