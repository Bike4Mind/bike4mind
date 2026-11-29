// The command that builds apps/client for a deploy. infra/web.ts passes it to sst.aws.Nextjs as
// `buildCommand` and scripts/check-opennext-build.mjs runs the same string, so the two cannot drift.
//
// It is sst 4.17.1's default (normalizeBuildCommand in platform/src/components/aws/nextjs.ts) plus
// `--prefix` on a new empty directory. Without the flag npm takes the monorepo root as its project,
// since apps/client is one of its workspaces, and reads the whole installed tree before it looks in
// the npx cache: seconds on every build that the flag avoids. With it the working directory, the
// package and the npx cache entry are unchanged. This npx no longer reads the root .npmrc, which
// only repeats npm's default registry, nor the global npmrc; user config and env still apply.
//
// `$(mktemp -d)` needs a POSIX shell, as the `build` script of apps/client already does. The
// directory has to exist (npm fails on a missing prefix) and npm writes nothing into it.

// Numeric segments only: openNextBuildCommand validates x.y.z before calling this.
function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/**
 * @param {string} version exact x.y.z OpenNext version
 * @returns {string}
 */
export function openNextBuildCommand(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`openNextVersion "${version}" is not an exact x.y.z version.`);
  }
  const packageName = compareVersions(version, '3.1.3') <= 0 ? 'open-next' : '@opennextjs/aws';
  return `npx --prefix "$(mktemp -d)" --yes ${packageName}@${version} build`;
}
