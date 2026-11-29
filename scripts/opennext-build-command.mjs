// The command that builds apps/client for a deploy. infra/web.ts passes it to sst.aws.Nextjs as
// `buildCommand` and scripts/check-opennext-build.mjs runs the same string, so the two cannot drift.
//
// It is what sst 4.17.1 runs by default (normalizeBuildCommand in
// platform/src/components/aws/nextjs.ts).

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
  return `npx --yes ${packageName}@${version} build`;
}
