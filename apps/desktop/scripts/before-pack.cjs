// electron-builder's beforePack hook (electron-builder.yml), run once per platform/arch packed: the
// pinned Node runtime for that target first, then the host program at the version being packaged,
// its manifest naming that runtime.
const { buildHostArtifact } = require('./host-artifact.cjs');
const { prepareNodeRuntime } = require('./node-runtime.cjs');

module.exports = async function beforePack(context, { prepare = prepareNodeRuntime, build = buildHostArtifact } = {}) {
  const node = await prepare(context);
  const manifest = build(context.packager.appInfo.version, { node });
  console.log(`  - host program ${manifest.version} packed (${manifest.tarball.size} bytes)`);
};
