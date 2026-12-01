import { homedir } from 'node:os';
import { join } from 'node:path';

/*
 * This computer's host program, under one root that is also the daemon's data directory
 * (`--data-dir`, see host/headless/cli.ts):
 *   versions/<version>/              one complete, verified build each:
 *     b4m-host.cjs ...               the unpacked host program
 *     runtime/node, runtime/LICENSE  the pinned Node runtime it runs on
 *   versions/<version>.tmp/          an install in progress; cleared by the next install
 *   current.json                     the active version, replaced whole by rename; no symlink
 *   install.lock                     one install at a time (installLock.ts)
 *   host.lock, host.sock, host.log   the daemon's own files
 *
 * The remote layout (remoteScripts.ts) differs on purpose: there a shell launcher in bin/ names
 * the active version; here nothing runs through a shell, so Desktop reads current.json and starts
 * the version's own runtime with its entry script directly.
 */

/** Platforms the local daemon runs on (host/headless/cli.ts refuses the rest). */
export const LOCAL_DAEMON_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(['darwin', 'linux']);

/** A packaged Desktop's root; a source run uses DEV_ROOT_NAME, so neither touches the other's install. */
export const PACKAGED_ROOT_NAME = 'host';
export const DEV_ROOT_NAME = 'host-dev';

export const ENTRY_FILE = 'b4m-host.cjs';
export const RUNTIME_DIRECTORY = 'runtime';
export const RUNTIME_LICENSE_FILE = 'LICENSE';
export const CURRENT_FILE = 'current.json';
export const INSTALL_LOCK_FILE = 'install.lock';
const VERSIONS_DIRECTORY = 'versions';
export const STAGING_SUFFIX = '.tmp';

/** `~/.b4m/host` for a packaged Desktop, `~/.b4m/host-dev` for a source run. */
export function localHostRoot(packaged: boolean, home: string = homedir()): string {
  return join(home, '.b4m', packaged ? PACKAGED_ROOT_NAME : DEV_ROOT_NAME);
}

/** The runtime binary's file name on this platform. */
export function runtimeBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'node.exe' : 'node';
}

export type LocalHostPaths = {
  root: string;
  versions: string;
  current: string;
  installLock: string;
  /** A version's directory; `staging` for the one an install is filling. */
  version(version: string, staging?: boolean): string;
  entry(versionDirectory: string): string;
  runtime(versionDirectory: string): string;
};

export function localHostPaths(root: string, platform: NodeJS.Platform = process.platform): LocalHostPaths {
  const versions = join(root, VERSIONS_DIRECTORY);
  return {
    root,
    versions,
    current: join(root, CURRENT_FILE),
    installLock: join(root, INSTALL_LOCK_FILE),
    version: (version, staging = false) => join(versions, staging ? `${version}${STAGING_SUFFIX}` : version),
    entry: versionDirectory => join(versionDirectory, ENTRY_FILE),
    runtime: versionDirectory => join(versionDirectory, RUNTIME_DIRECTORY, runtimeBinaryName(platform)),
  };
}
