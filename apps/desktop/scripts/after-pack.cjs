// electron-builder's afterPack hook (electron-builder.yml): runs before signing, once per
// platform/arch packed, and fails the build unless the app holds that target's Node runtime.
const { verifyPackedNodeRuntime } = require('./node-runtime.cjs');

module.exports = async function afterPack(context) {
  verifyPackedNodeRuntime(context);
};
