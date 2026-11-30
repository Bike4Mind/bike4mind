// electron-builder `mac.sign` hook (electron-builder.yml): electron-builder's own signing, except that
// the bundled Node runtime is signed with build/entitlements.node.plist instead of the app's
// inherited entitlements, which it does not need. sign-mac-selfsigned.cjs applies the same override.
const path = require('node:path');
const { createRequire } = require('node:module');
const { RESOURCE_DIR } = require('./node-runtime.cjs');

const builder = createRequire(require.resolve('electron-builder/package.json'));
const builderLib = createRequire(builder.resolve('app-builder-lib/package.json'));

const NODE_ENTITLEMENTS = path.join(__dirname, '..', 'build', 'entitlements.node.plist');

/** `options` (@electron/osx-sign's) with the Node runtime's per-file entitlements swapped in. */
function withNodeRuntimeEntitlements(options) {
  const nodeBinary = path.join(options.app, 'Contents', 'Resources', RESOURCE_DIR, 'node');
  const optionsForFile = options.optionsForFile;
  return {
    ...options,
    optionsForFile: filePath => {
      const fileOptions = optionsForFile ? optionsForFile(filePath) : {};
      return filePath === nodeBinary ? { ...fileOptions, entitlements: NODE_ENTITLEMENTS } : fileOptions;
    },
  };
}

async function signApp(options) {
  const { sign } = builderLib('./out/codeSign/macCodeSign');
  await sign(withNodeRuntimeEntitlements(options));
}

module.exports = signApp;
module.exports.withNodeRuntimeEntitlements = withNodeRuntimeEntitlements;
module.exports.NODE_ENTITLEMENTS = NODE_ENTITLEMENTS;
