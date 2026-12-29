import type { AppCapabilityKind } from '@bike4mind/common';

// Types the main renderer sees for installed apps (main/apps/). The install UI consumes these;
// they carry nothing a page could use to act as an app, only what a list or a launch error shows.

/**
 * Why an installed app did not open. Each reason is something the UI can explain on its own:
 *  - `signed_out` / `offline`: the runtime is online and signed-in only.
 *  - `not_installed`: the signed-in account has no install with this id.
 *  - `revoked` / `disabled`: the server's record says so; `reason` is the record's own reason,
 *    or null when this client does not know it.
 *  - `unsupported`: this client cannot run it. `record`: the install record uses something this
 *    client does not know; `bundle`: the bundle does; `api_version`: the app needs a bridge
 *    version this client does not speak.
 *  - `unverifiable`: the bundle did not match its hash, the install's pinned hash, or a file's
 *    hash, so nothing of it is served.
 *  - `unavailable`: the server or a download failed; trying again later may work.
 */
export type InstalledAppLaunchRefusal =
  | { reason: 'signed_out' }
  | { reason: 'offline' }
  | { reason: 'not_installed' }
  | { reason: 'revoked'; detail: string | null }
  | { reason: 'disabled'; detail: string | null }
  | { reason: 'unsupported'; detail: 'record' | 'bundle' | 'api_version' }
  | { reason: 'unverifiable'; detail: 'malformed' | 'hash_mismatch' | 'pin_mismatch' | 'file_mismatch' }
  | { reason: 'unavailable'; detail: string };

export type InstalledAppLaunchRefusalReason = InstalledAppLaunchRefusal['reason'];

export type InstalledAppOpenResult = { status: 'opened' } | { status: 'refused'; refusal: InstalledAppLaunchRefusal };

export type InstalledAppUninstallResult =
  | { status: 'uninstalled' }
  | { status: 'failed'; reason: 'signed_out' | 'offline' | 'not_installed' | 'unavailable'; detail?: string };

/** The artifact version the user reviewed; the install pins it. `name` and `icon` only when changed. */
export type InstalledAppInstallRequest = { artifactId: string; artifactVersion: number; name?: string; icon?: string };

/**
 * `forbidden` and `conflict` each cover several server rules (turned off or machine tier; already
 * installed or too many installs), so `detail` carries the server's own sentence.
 */
export type InstalledAppInstallFailureReason =
  | 'signed_out'
  | 'offline'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'not_installable'
  | 'rate_limited'
  | 'unavailable';

export type InstalledAppInstallResult =
  /** `appId` is null when this client cannot read the record the server answered with. */
  | { status: 'installed'; appId: string | null }
  | { status: 'failed'; reason: InstalledAppInstallFailureReason; detail?: string };

/** One row of the installed-apps list, as the main renderer shows it. */
export type InstalledAppSummary = {
  appId: string;
  /** Null when the server sent a record this client cannot read a name from. */
  name: string | null;
  /** The chosen emoji; null draws the default. */
  icon: string | null;
  /** `unknown`: a state this client does not know, which it never launches. */
  state: 'active' | 'disabled' | 'revoked' | 'unknown';
  /** False when this client cannot read the record; such an app never launches here. */
  supported: boolean;
  /** Whether a launch would be attempted (supported and active); the launch can still refuse. */
  runnable: boolean;
  /** Whether its window is open now. */
  running: boolean;
  /** These four are null or empty for a record this client cannot read. */
  artifactId: string | null;
  artifactVersion: number | null;
  grants: AppCapabilityKind[];
  declined: AppCapabilityKind[];
};

/** Pushed to the main renderer whenever the list or a window's state changes. */
export type InstalledAppsSnapshot = {
  apps: InstalledAppSummary[];
};
