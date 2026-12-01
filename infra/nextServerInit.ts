// SST emits an `outer:` injection at the top level of the server-index.mjs it wraps around index.mjs
// (buildHandlerWrapper in platform function.ts), pinned by infra/__tests__/nextServerInit.test.ts.
export const LOAD_SERVER_BUNDLE_IN_INIT = 'outer:await import("./index.mjs");';
