/**
 * Whether this computer's host runs in the local `b4m-host` daemon (main/host/local) rather than
 * in Desktop's own process. Off means today's in-process host, untouched. Each platform's cutover
 * turns its own default on; until then a developer turns it on with
 * `B4M_DESKTOP_LOCAL_DAEMON=1` (and off again with `0`). Windows has no daemon yet, so the
 * override cannot turn it on there.
 */

export const LOCAL_DAEMON_ENV = 'B4M_DESKTOP_LOCAL_DAEMON';

/** Per-platform defaults; a platform missing here is off. */
export const LOCAL_DAEMON_DEFAULTS: Readonly<Partial<Record<NodeJS.Platform, boolean>>> = {
  darwin: false,
  linux: false,
};

/** Platforms the daemon runs on (host/headless/cli.ts refuses the rest). */
const DAEMON_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(['darwin', 'linux']);

export function localDaemonEnabled(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!DAEMON_PLATFORMS.has(platform)) return false;
  const override = env[LOCAL_DAEMON_ENV]?.trim();
  if (override === '1') return true;
  if (override === '0') return false;
  return LOCAL_DAEMON_DEFAULTS[platform] === true;
}
