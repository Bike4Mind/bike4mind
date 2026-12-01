// SST emits an `outer:` injection at the top level of the server-index.mjs it wraps around index.mjs (platform
// function.ts); infra/__tests__/nextServerInit.test.ts pins that, scripts/check-opennext-build.mjs the handler file.
export const LOAD_SERVER_BUNDLE_IN_INIT = 'outer:await import("./index.mjs");';
