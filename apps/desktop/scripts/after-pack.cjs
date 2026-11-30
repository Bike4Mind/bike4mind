// electron-builder's afterPack hook (electron-builder.yml): runs before the app is signed, once per
// platform/arch packed, and fails the build unless the app holds that target's Node runtime. It
// then records the runtime binary's hash in the host manifest: final on Windows (signed as it was
// copied) and Linux, and replaced by mac-sign.cjs on a signed macOS build.
const { recordShippedNodeRuntime, resourcesDirOf, verifyPackedNodeRuntime } = require('./node-runtime.cjs');

module.exports = async function afterPack(context, { verify = verifyPackedNodeRuntime } = {}) {
  verify(context);
  recordShippedNodeRuntime(resourcesDirOf(context));
};
