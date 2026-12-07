import { z } from 'zod';
import nodeRuntimeFile from '../../../../../node-runtime.json';

/*
 * The Node.js builds Desktop downloads for remote machines. The data lives in node-runtime.json
 * beside the pins Desktop packages for itself: `targets` holds the ones it also ships (macOS
 * arm64 and Linux x64 are both), `remoteOnlyTargets` the rest. scripts/node-runtime.cjs packages
 * from `targets` alone, so nothing here can add a byte to an installer.
 *
 * Remote machines unpack with the system `tar`, so only the .tar.gz builds are used (`xz` is
 * missing on minimal Linux images). Linux means glibc: the official builds do not run on musl,
 * which is why no musl target exists.
 */

export const REMOTE_RUNTIME_KEYS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const;
export type RemoteRuntimeKey = (typeof REMOTE_RUNTIME_KEYS)[number];

export type RemoteRuntimeTarget = { os: 'darwin' | 'linux'; arch: 'arm64' | 'x64' };

export type RemoteRuntimePin = {
  key: RemoteRuntimeKey;
  nodeVersion: string;
  url: string;
  /** Lowercase hex SHA-256 of the archive, from the official SHASUMS256.txt. */
  sha256: string;
  /** The archive's file name, which is also what the cache stores it as. */
  archiveName: string;
};

export type RemoteRuntimePins = {
  nodeVersion: string;
  byKey: Readonly<Record<RemoteRuntimeKey, RemoteRuntimePin>>;
};

/** The only host Node archives are fetched from, compared as a whole origin (scheme, host, port). */
export const NODE_DISTRIBUTION_ORIGIN = 'https://nodejs.org';

const NODE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

const pinSchema = z.object({
  url: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'not a lowercase hex SHA-256'),
});

const pinsFileSchema = z.object({
  version: z.string().regex(NODE_VERSION, 'not x.y.z'),
  targets: z.record(z.string(), pinSchema),
  remoteOnlyTargets: z.record(z.string(), pinSchema).default({}),
});

/** The archive nodejs.org publishes for `key`; a pin must name exactly this URL. */
export function officialRemoteRuntimeUrl(nodeVersion: string, key: RemoteRuntimeKey): string {
  return `${NODE_DISTRIBUTION_ORIGIN}/dist/v${nodeVersion}/${remoteRuntimeArchiveName(nodeVersion, key)}`;
}

export function remoteRuntimeArchiveName(nodeVersion: string, key: RemoteRuntimeKey): string {
  return `node-v${nodeVersion}-${key}.tar.gz`;
}

/**
 * Checks the pins file's contents. Throws on a file that does not pin all four remote targets at
 * their official URLs: the file is repository data, so a bad one is a build defect to see at once.
 */
export function parseRemoteRuntimePins(raw: unknown): RemoteRuntimePins {
  const file = pinsFileSchema.parse(raw);
  const byKey = {} as Record<RemoteRuntimeKey, RemoteRuntimePin>;
  for (const key of REMOTE_RUNTIME_KEYS) {
    const pin = file.remoteOnlyTargets[key] ?? file.targets[key];
    if (pin === undefined) throw new Error(`node-runtime.json pins no remote runtime for ${key}`);
    const expectedUrl = officialRemoteRuntimeUrl(file.version, key);
    if (pin.url !== expectedUrl) throw new Error(`node-runtime.json: ${key} url must be ${expectedUrl}`);
    byKey[key] = {
      key,
      nodeVersion: file.version,
      url: pin.url,
      sha256: pin.sha256,
      archiveName: remoteRuntimeArchiveName(file.version, key),
    };
  }
  return { nodeVersion: file.version, byKey };
}

export const remoteRuntimePins: RemoteRuntimePins = parseRemoteRuntimePins(nodeRuntimeFile);

const OS_NAMES: Readonly<Record<string, RemoteRuntimeTarget['os']>> = {
  darwin: 'darwin',
  Darwin: 'darwin',
  linux: 'linux',
  Linux: 'linux',
};
const ARCH_NAMES: Readonly<Record<string, RemoteRuntimeTarget['arch']>> = {
  arm64: 'arm64',
  aarch64: 'arm64',
  x64: 'x64',
  x86_64: 'x64',
  amd64: 'x64',
};

/**
 * Maps a machine's OS and CPU names, as `uname -s` / `uname -m` or Node's `process.platform` /
 * `process.arch` spell them, to a target. Null for anything outside the four remote targets.
 */
export function resolveRemoteRuntimeTarget(os: string, arch: string): RemoteRuntimeTarget | null {
  const resolvedOs = Object.hasOwn(OS_NAMES, os) ? OS_NAMES[os] : undefined;
  const resolvedArch = Object.hasOwn(ARCH_NAMES, arch) ? ARCH_NAMES[arch] : undefined;
  return resolvedOs && resolvedArch ? { os: resolvedOs, arch: resolvedArch } : null;
}

export function remoteRuntimeKeyOf(target: RemoteRuntimeTarget): RemoteRuntimeKey {
  return `${target.os}-${target.arch}`;
}
