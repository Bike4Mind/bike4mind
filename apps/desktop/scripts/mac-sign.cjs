// electron-builder `mac.sign` hook (electron-builder.yml): electron-builder's own signing, except that
// the bundled Node runtime is signed with build/entitlements.node.plist instead of the app's
// inherited entitlements, which it does not need, and the host manifest records the runtime binary
// as signed. sign-mac-selfsigned.cjs signs through signMacApp too.
const path = require('node:path');
const { createRequire } = require('node:module');
const { RESOURCE_DIR, assertShippedNodeRuntimeRecorded, recordShippedNodeRuntime } = require('./node-runtime.cjs');

const builder = createRequire(require.resolve('electron-builder/package.json'));
const builderLib = createRequire(builder.resolve('app-builder-lib/package.json'));

const NODE_ENTITLEMENTS = path.join(__dirname, '..', 'build', 'entitlements.node.plist');

const resourcesDirOf = app => path.join(app, 'Contents', 'Resources');

/**
 * `options` (@electron/osx-sign's) with the Node runtime's per-file entitlements swapped in, and the
 * runtime's signed hash written into the host manifest just before the app itself is signed.
 * osx-sign signs every nested file first and the app last, asking optionsForFile for each just
 * before signing it, so the app's turn is the one moment the runtime is final and the manifest is
 * not yet sealed. signMacApp checks the result, so a change to that order fails the build.
 */
function withNodeRuntimeSigning(options) {
  const nodeBinary = path.join(resourcesDirOf(options.app), RESOURCE_DIR, 'node');
  const optionsForFile = options.optionsForFile;
  return {
    ...options,
    optionsForFile: filePath => {
      const fileOptions = optionsForFile ? optionsForFile(filePath) : {};
      if (filePath === options.app) recordShippedNodeRuntime(resourcesDirOf(options.app));
      return filePath === nodeBinary ? { ...fileOptions, entitlements: NODE_ENTITLEMENTS } : fileOptions;
    },
  };
}

/** Signs the app with `sign` (electron-builder's macCodeSign.sign) through withNodeRuntimeSigning. */
async function signMacApp(options, sign) {
  await sign(withNodeRuntimeSigning(options));
  assertShippedNodeRuntimeRecorded(resourcesDirOf(options.app));
}

async function signApp(options) {
  await signMacApp(options, builderLib('./out/codeSign/macCodeSign').sign);
}

module.exports = signApp;
module.exports.signMacApp = signMacApp;
module.exports.withNodeRuntimeSigning = withNodeRuntimeSigning;
module.exports.NODE_ENTITLEMENTS = NODE_ENTITLEMENTS;
