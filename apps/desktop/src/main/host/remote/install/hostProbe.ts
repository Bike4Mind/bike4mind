import { z } from 'zod';
import type { HostInstallFailure } from '@shared/hostConnection';
import { HOST_EXIT_CODES } from '../../../../host/headless/exitCodes';
import { remoteRuntimePins, resolveRemoteRuntimeTarget } from '../runtime';
import { isHostVersion } from './hostArtifact';
import { isNodeRuntimeVersion, PROBE_PREFIX } from './remoteScripts';

/**
 * What every driver's probe reports about a machine (see hostInstallDriver.ts). `launcher`:
 * absent when the launcher is missing; otherwise the version the active build reports, or the exit
 * code it failed with. `daemon`: the version of the live daemon, `unknown` when its lock could not
 * be read.
 */
export type HostProbe = {
  os: string;
  arch: string;
  installedVersions: string[];
  launcher: { state: 'absent' } | { state: 'works'; version: string } | { state: 'fails'; exitCode: number };
  daemon: { state: 'none' } | { state: 'running'; version: string } | { state: 'unknown' };
};

/** The SHA-256 tool a remote machine has, in the order the runtime install script tries them. */
export type RemoteShaTool = 'sha256sum' | 'shasum' | 'openssl';

/**
 * What PROBE_SCRIPT finds on a remote machine besides HostProbe. `tools`: what installing the
 * pinned runtime takes. `libc`: null on macOS. `freeKb`: free space where `~/.b4m` lives, null when
 * `df` could not say. `runtimes`: the installed Node runtimes that run. `launcherNode`: the node the
 * launcher names, the pinned runtime or (`system`) the machine's own Node.js, which an older Desktop
 * wrote.
 */
export type RemoteHostProbe = HostProbe & {
  tools: { tar: boolean; gzip: boolean; sha: RemoteShaTool | null };
  libc: 'glibc' | 'musl' | 'unknown' | null;
  freeKb: number | null;
  runtimes: string[];
  launcherNode: { kind: 'pinned'; nodeVersion: string } | { kind: 'system' } | { kind: 'absent' };
};

const yesNo = z.tuple([z.enum(['yes', 'no'])]);

const probeLines = z.object({
  format: z.tuple([z.literal('2')]),
  os: z.tuple([z.string()]),
  arch: z.tuple([z.string()]),
  tar: yesNo,
  gzip: yesNo,
  sha: z.tuple([z.enum(['sha256sum', 'shasum', 'openssl', 'none'])]),
  libc: z.tuple([z.enum(['glibc', 'musl', 'unknown', 'na'])]),
  freeKb: z.tuple([z.union([z.literal('unknown'), z.string().regex(/^[0-9]{1,15}$/)])]),
  runtime: z.array(z.string()).optional(),
  installed: z.array(z.string()).optional(),
  launcherNode: z.tuple([z.union([z.enum(['system', 'absent']), z.string().regex(/^pinned:[0-9.]+$/)])]),
  launcherExit: z.tuple([z.string().regex(/^[0-9]+$/)]).optional(),
  active: z.tuple([z.string()]).optional(),
  daemon: z.tuple([z.string()]).optional(),
  end: z.tuple([z.literal('1')]),
});

/** Free space, in KiB, below which installing the runtime is refused: it unpacks to about 190 MB beside its 58 MB archive. */
export const RUNTIME_INSTALL_MIN_FREE_KB = 400 * 1024;

function launcherNodeOf(value: string): RemoteHostProbe['launcherNode'] {
  if (value === 'system' || value === 'absent') return { kind: value };
  const nodeVersion = value.slice('pinned:'.length);
  // A launcher naming no runtime this Desktop could have written reads as one an older Desktop wrote.
  return isNodeRuntimeVersion(nodeVersion) ? { kind: 'pinned', nodeVersion } : { kind: 'system' };
}

/**
 * Parses the probe's stdout. Only `b4m-probe` lines count, so a login shell's greeting cannot be
 * mistaken for an answer; anything else wrong (a missing key, a repeated one, no end line, a format
 * this Desktop did not send) makes the whole answer unreadable rather than half read. Returns null
 * then. Desktop sends the probe itself each time, so only the format it sends can come back.
 */
export function parseHostProbe(lines: readonly string[]): RemoteHostProbe | null {
  const values: Record<string, string[]> = {};
  const prefix = `${PROBE_PREFIX} `;
  for (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);
    const space = rest.indexOf(' ');
    const key = space === -1 ? rest : rest.slice(0, space);
    const value = space === -1 ? '' : rest.slice(space + 1);
    (values[key] ??= []).push(value);
  }
  const parsed = probeLines.safeParse(values);
  if (!parsed.success) return null;
  const answer = parsed.data;

  const exitCode = answer.launcherExit ? Number(answer.launcherExit[0]) : null;
  const active = answer.active?.[0] ?? '';
  const daemon = answer.daemon?.[0];
  const sha = answer.sha[0];
  const libc = answer.libc[0];
  const freeKb = answer.freeKb[0];

  let launcher: HostProbe['launcher'] = { state: 'absent' };
  if (exitCode === 0 && isHostVersion(active)) launcher = { state: 'works', version: active };
  else if (exitCode !== null)
    launcher = { state: 'fails', exitCode: exitCode === 0 ? HOST_EXIT_CODES.failure : exitCode };

  return {
    os: answer.os[0],
    arch: answer.arch[0],
    tools: { tar: answer.tar[0] === 'yes', gzip: answer.gzip[0] === 'yes', sha: sha === 'none' ? null : sha },
    libc: libc === 'na' ? null : libc,
    freeKb: freeKb === 'unknown' ? null : Number(freeKb),
    runtimes: (answer.runtime ?? []).filter(isNodeRuntimeVersion),
    installedVersions: (answer.installed ?? []).filter(isHostVersion),
    launcherNode: launcherNodeOf(answer.launcherNode[0]),
    launcher,
    daemon:
      daemon === undefined || daemon === ''
        ? { state: 'none' }
        : daemon === 'unknown' || !isHostVersion(daemon)
          ? { state: 'unknown' }
          : { state: 'running', version: daemon },
  };
}

/** Whether the machine already has the pinned runtime, so an install sends none. */
export const hasRuntime = (probe: RemoteHostProbe, nodeVersion: string = remoteRuntimePins.nodeVersion): boolean =>
  probe.runtimes.includes(nodeVersion);

const megabytes = (kb: number): string => `${Math.floor(kb / 1024)} MB`;

/**
 * Why the host program cannot be installed on the probed machine, or null when it can: a system or
 * CPU no pinned runtime exists for, and a missing tar. When the pinned runtime (`nodeVersion`) is
 * not there yet, also what installing it takes: gzip, a SHA-256 tool, glibc rather than musl on
 * Linux, and RUNTIME_INSTALL_MIN_FREE_KB of free space.
 */
export function installBlocker(
  probe: RemoteHostProbe,
  label: string,
  nodeVersion: string = remoteRuntimePins.nodeVersion
): HostInstallFailure | null {
  const failure = (
    kind: Exclude<HostInstallFailure['kind'], 'runtimeDownloadFailed'>,
    detail: string
  ): HostInstallFailure => ({ kind, detail, stderrTail: '' });
  if (resolveRemoteRuntimeTarget(probe.os, probe.arch) === null) {
    return failure(
      'unsupportedPlatform',
      `${label} runs ${probe.os} on ${probe.arch}; the Bike4Mind host program runs on macOS and Linux, on x86_64 or arm64`
    );
  }
  if (!probe.tools.tar) return failure('unsupportedPlatform', `${label} has no tar command, which installing needs`);
  if (hasRuntime(probe, nodeVersion)) return null;
  if (probe.libc === 'musl') {
    return failure(
      'unsupportedLibc',
      `${label} runs Linux with the musl C library (Alpine, for example); the Node runtime the host program runs on needs glibc, as Debian, Ubuntu, Fedora and most other distributions have${
        probe.launcher.state === 'works'
          ? `. The host program already installed on ${label} keeps running as it is, but cannot be updated`
          : ''
      }`
    );
  }
  if (!probe.tools.gzip) return failure('unsupportedPlatform', `${label} has no gzip command, which installing needs`);
  if (!probe.tools.sha) {
    return failure(
      'unsupportedPlatform',
      `${label} has none of sha256sum, shasum or openssl, one of which installing needs to check what it receives`
    );
  }
  if (probe.freeKb !== null && probe.freeKb < RUNTIME_INSTALL_MIN_FREE_KB) {
    return failure(
      'diskFull',
      `${label} has ${megabytes(probe.freeKb)} free in its home directory; installing the host program and its Node runtime needs ${megabytes(RUNTIME_INSTALL_MIN_FREE_KB)}`
    );
  }
  return null;
}
