/**
 * Copy the runtime assets hydrated premium overlays declare for the browser (target `public`)
 * into public/, straight from the installed packages so the served file always matches the
 * version the overlay's code was built against. Declarations and resolution live in
 * ./premium-packages.mjs.
 *
 * No-op on open-core installs. Runs via pnpm postinstall / predev / prebuild.
 */

import { copyFileSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { resolveRuntimeAssets } from './premium-packages.mjs';

const LOG_PREFIX = '[copy-premium-runtime-assets]';
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

function main() {
  // Unresolved assets are already warned about by the resolver, naming the overlay and package.
  const { resolved } = resolveRuntimeAssets(undefined, 'public');
  if (resolved.length === 0) {
    console.log(`${LOG_PREFIX} no overlay runtime assets for public/ - nothing to copy`);
    return;
  }

  mkdirSync(PUBLIC_DIR, { recursive: true });
  for (const asset of resolved) {
    copyFileSync(asset.source, path.join(PUBLIC_DIR, asset.to));
    console.log(`${LOG_PREFIX} ${asset.overlay}: copied ${asset.package}/${path.basename(asset.source)} -> public/${asset.to}`);
  }
}

try {
  main();
} catch (error) {
  console.error(`${LOG_PREFIX} failed:`, error);
  process.exit(1);
}
