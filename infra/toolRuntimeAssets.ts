/**
 * Runtime assets that must sit next to the bundle of a Lambda able to execute the tool set.
 *
 * An `sst.aws.Function` ships one esbuild bundle plus whatever `copyFiles` names, and nothing
 * else. Any dependency that loads a sibling binary at runtime - rather than importing it - is
 * therefore invisible to the bundler and has to be listed here explicitly:
 *
 *  - `tiktoken` reads `tiktoken_bg.wasm` from the bundle root.
 *  - premium overlays declare their own binaries in `b4mContributions.runtimeAssets` (target
 *    `lambda`), resolved by apps/client/scripts/premium-packages.mjs. A missing copy surfaces
 *    as an `ENOENT ... /var/task/<file>` on first use in agent mode and the Slack quest path,
 *    while the chat path keeps working.
 *
 * The other compute surfaces are already covered by different mechanisms and need nothing
 * here: the ChatCompletion Fargate image and the Next.js server both carry real node_modules,
 * and the browser gets the `public` target assets from the client's postinstall copy.
 *
 * `infra/__tests__/toolRuntimeAssets.test.ts` fails the build if a Lambda whose handler can
 * reach the premium tool map stops using this list.
 */

import path from 'path';

import { resolveRuntimeAssets } from '../apps/client/scripts/premium-packages.mjs';

/** An `sst.aws.Function` `copyFiles` entry. */
export type RuntimeAsset = { from: string; to: string };

/** Needed by every LLM-executing Lambda, tool-capable or not. */
const TIKTOKEN_ASSET: RuntimeAsset = {
  from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
  to: 'tiktoken_bg.wasm',
};

/**
 * The asset list for a set of resolved overlay assets. Split out from `toolRuntimeAssets()` so
 * it stays testable on a checkout with no overlay hydrated.
 *
 * `appRoot` must be the same root SST resolves `copyFiles` against, since it does
 * `path.join($cli.paths.root, entry.from)`: an absolute `from` would be joined onto the root
 * rather than replacing it, so every entry has to be relative to it.
 */
export function buildToolRuntimeAssets(assets: { source: string; to: string }[], appRoot: string): RuntimeAsset[] {
  const core = [TIKTOKEN_ASSET];
  const overlay = assets.filter(asset => {
    const clash = core.some(entry => entry.to === asset.to);
    if (clash) console.warn(`[toolRuntimeAssets] overlay asset "${asset.to}" would replace a core asset, skipping it`);
    return !clash;
  });
  return [...core, ...overlay.map(asset => ({ from: path.relative(appRoot, asset.source), to: asset.to }))];
}

/**
 * `copyFiles` for a Lambda that can execute the tool set.
 *
 * Overlay entries exist only when the overlay is hydrated and its package resolves: SST
 * `stat()`s every `copyFiles` source, so an unconditional entry would fail `sst deploy`
 * outright on an open-core build. A hydrated overlay whose asset does not resolve is warned
 * about by the resolver at synth time.
 *
 * `appRoot` defaults to `$cli.paths.root` - read at call time, so tests can pass a root
 * without the SST global existing. Deriving it from `import.meta.url` instead would be wrong
 * the moment SST bundles the config.
 */
export function toolRuntimeAssets(appRoot: string = $cli.paths.root): RuntimeAsset[] {
  return buildToolRuntimeAssets(resolveRuntimeAssets(appRoot, 'lambda').resolved, appRoot);
}
