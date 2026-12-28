import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Runs HyperFrames with no network for a scene the director wrote. HyperFrames' own page restriction still lets a page
 * reach the public internet, and the CLI itself downloads media a page names, so both are closed here: Chrome starts
 * through a wrapper that sends everything but the composition's page server to a dead proxy, and the CLI's Node process
 * is refused every connection and name lookup beyond this computer.
 */

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

// Chrome takes the last of a repeated switch, so ours follow the CLI's. The CLI's bypass list names its page server and
// closes the rest of loopback; without one, loopback is closed entirely and the page fails to load.
const browserWrapper = (chromePath: string): string => `#!/bin/sh
bypass='--proxy-bypass-list=<-loopback>'
for arg in "$@"; do
  case "$arg" in '--proxy-bypass-list=<-loopback>'*) bypass='' ;; esac
done
exec ${shellQuote(chromePath)} "$@" $bypass --proxy-server=http://127.0.0.1:9 \\
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost' \\
  --disable-quic --force-webrtc-ip-handling-policy=disable_non_proxied_udp
`;

const NODE_GUARD = `'use strict';
const net = require('node:net');
const dns = require('node:dns');
const isLocal = host =>
  host === undefined || host === null || host === '' ||
  /^(localhost|[\\w-]+\\.localhost|127(\\.\\d{1,3}){3}|::1|\\[::1\\])$/i.test(String(host));
const refusal = host =>
  Object.assign(new Error('No network while rendering a scene: ' + host), { code: 'ERR_B4M_OFFLINE' });

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const host = first && typeof first === 'object' ? first.host : typeof second === 'string' ? second : undefined;
  if (isLocal(host)) return connect.apply(this, args);
  process.nextTick(() => this.destroy(refusal(host)));
  return this;
};

for (const [target, promised] of [[dns, false], [dns.promises, true]]) {
  for (const name of Object.keys(target)) {
    if (!/^(lookup|resolve|reverse)/.test(name) || typeof target[name] !== 'function') continue;
    const original = target[name];
    target[name] = function (host, ...rest) {
      if (isLocal(host)) return original.call(this, host, ...rest);
      if (promised) return Promise.reject(refusal(host));
      const callback = rest.at(-1);
      if (typeof callback === 'function') process.nextTick(callback, refusal(host));
    };
  }
}
require('node:module').syncBuiltinESMExports();
`;

/** Writes the launch files into `dir`, which must not be served to the page; returns the variables to run the CLI with. */
export async function writeOfflineLaunch(dir: string, chromePath: string): Promise<Record<string, string>> {
  const browser = join(dir, 'offline-chrome');
  const guard = join(dir, 'offline-node.cjs');
  await writeFile(browser, browserWrapper(chromePath), { mode: 0o755 });
  await chmod(browser, 0o755);
  await writeFile(guard, NODE_GUARD);
  return {
    HYPERFRAMES_BROWSER_PATH: browser,
    HYPERFRAMES_CHROME_SANDBOX: '1',
    HYPERFRAMES_NO_TELEMETRY: '1',
    PRODUCER_RESTRICT_PAGE_NETWORK: 'true',
    NODE_OPTIONS: `--require ${JSON.stringify(guard)}`,
  };
}
