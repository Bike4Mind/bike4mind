import { compareCores, parseVersion } from './semver';

/**
 * How the build of the host program on a machine relates to this Desktop's build. Main decides
 * installs by it (HostProvisioner, localDaemon) and the renderer shows it (hostPresentation), so
 * the two can never disagree about a host.
 *
 * - `same`: the build this Desktop installs.
 * - `hostOlder` / `hostNewer`: an earlier or later build in a known order.
 * - `differentBuild`: the same release (`core`) built another way, with no order between the two:
 *   a source run, a local package, a dirty tree, another release channel. Neither replaces the
 *   other without the user asking.
 * - `unknown`: either version is missing or is not a version.
 */
export type HostBuildRelation =
  | { kind: 'same' }
  | { kind: 'hostOlder' }
  | { kind: 'hostNewer' }
  | { kind: 'differentBuild'; core: string }
  | { kind: 'unknown' };

/** Where a build sits in its channel's sequence: two builds on the same `line` order by `ordinal`. */
type ChannelPosition = { line: string; ordinal: number };

const CANARY_TIMESTAMP = /^\d{14}$/;
const NUMBER = /^[1-9]\d*$/;

/**
 * The channel rule, the one place it is written down. Prerelease identifiers name a channel, not a
 * point in time: `0.3.0-dev.g1a2b` sorts after `0.3.0-canary.2026...` alphabetically, though a
 * source run can be older or newer than any canary of that release. So only builds of one channel
 * whose format carries a sequence are ordered, and only by that sequence:
 *
 * - `canary.<UTC yyyymmddhhmmss>.<sha>` (the canary packaging script): by build time.
 * - `pr.<pull request>.<run>` (scripts/desktop_release_version.py previews): by run, within one pull request.
 *
 * Everything else has no position: `dev.<sha>[.dirty]` (scripts/dev-version.cjs),
 * `local.<sha>` (scripts/package-local.cjs), any `.dirty` build, and a release against a
 * prerelease of its own core (a canary or a source run is cut after the release tag it names).
 */
function channelPosition(prerelease: readonly string[]): ChannelPosition | null {
  if (prerelease.length !== 3) return null;
  const [channel, sequence, last] = prerelease;
  if (channel === 'canary' && CANARY_TIMESTAMP.test(sequence) && last !== 'dirty')
    return { line: 'canary', ordinal: Number(sequence) };
  if (channel === 'pr' && NUMBER.test(sequence) && NUMBER.test(last))
    return { line: `pr.${sequence}`, ordinal: Number(last) };
  return null;
}

/**
 * Relates the host program's build (`hostVersion`) to this Desktop's (`desktopVersion`). The
 * release core decides first, whatever the prerelease says; within one core, only identical
 * strings are `same`, and only builds with a position on one channel line are ordered.
 */
export function relateHostBuild(hostVersion: string, desktopVersion: string): HostBuildRelation {
  if (hostVersion === '' || desktopVersion === '') return { kind: 'unknown' };
  if (hostVersion === desktopVersion) return { kind: 'same' };
  const host = parseVersion(hostVersion);
  const desktop = parseVersion(desktopVersion);
  if (!host || !desktop) return { kind: 'unknown' };

  const core = compareCores(host, desktop);
  if (core !== 0) return { kind: core < 0 ? 'hostOlder' : 'hostNewer' };
  // Build metadata and a leading `v` are not part of a build's identity.
  if (host.prerelease.length === 0 && desktop.prerelease.length === 0) return { kind: 'same' };

  const hostPosition = channelPosition(host.prerelease);
  const desktopPosition = channelPosition(desktop.prerelease);
  if (hostPosition && desktopPosition && hostPosition.line === desktopPosition.line) {
    if (hostPosition.ordinal < desktopPosition.ordinal) return { kind: 'hostOlder' };
    if (hostPosition.ordinal > desktopPosition.ordinal) return { kind: 'hostNewer' };
  }
  return { kind: 'differentBuild', core: host.core.join('.') };
}
