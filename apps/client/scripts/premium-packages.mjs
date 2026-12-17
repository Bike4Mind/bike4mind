/**
 * Reads what hydrated premium overlays declare in their package.json `b4mContributions` for the
 * build: which packages Next.js must transpile (`nextTranspile: true`) and which installed files
 * must ship next to the app (`runtimeAssets`).
 *
 * A runtimeAssets entry is `{ package, file, to, targets, resolveFrom? }`: `file` sits next to the
 * resolved entry of `package` (resolved from `<overlay>/<resolveFrom>`, then the workspace roots),
 * is copied as `to`, and `targets` lists the surfaces that need it: `public` (the browser bundle,
 * see ./copy-premium-runtime-assets.mjs) and/or `lambda` (infra/toolRuntimeAssets.ts).
 *
 * Lives in apps/client/scripts, not the repo-root scripts/, because the client's postinstall
 * imports it and several Dockerfiles (root, chatcompletion, selfhost) COPY only this dir before
 * installing dependencies.
 */

import path from 'path';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);

/**
 * `<root>` when this module runs from source (the pnpm scripts). Callers inside a bundle (SST
 * evaluates sst.config.ts as one) must pass their own root.
 */
export const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const RUNTIME_ASSET_TARGETS = ['public', 'lambda'];

const LOG_PREFIX = '[premium-packages]';

function pointsAtLink(repoRoot, pkgName, dir) {
  const target = realpathSync(path.join(repoRoot, 'packages/premium', dir));
  return [path.join(repoRoot, 'apps/client'), repoRoot].some(root => {
    try {
      return realpathSync(path.join(root, 'node_modules', ...pkgName.split('/'))) === target;
    } catch {
      return false;
    }
  });
}

/**
 * Overlay packages under `<root>/packages/premium/*`, sorted by directory. A repeated package
 * name keeps the directory pnpm links, else the sorted-first one.
 * Must stay in sync with discoverOverlayPackages() in ./generate-premium-glue.mjs.
 *
 * @param {string} [repoRoot]
 * @returns {{ name: string, dir: string, contributions: unknown }[]}
 */
export function discoverPremiumPackages(repoRoot = DEFAULT_REPO_ROOT) {
  const premiumDir = path.join(repoRoot, 'packages/premium');
  if (!existsSync(premiumDir)) return [];

  const packages = [];
  const byName = new Map();
  const entries = readdirSync(premiumDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(premiumDir, entry.name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch {
      continue; // malformed package.json
    }
    if (!pkg || typeof pkg.name !== 'string') continue;
    const candidate = { name: pkg.name, dir: entry.name, contributions: pkg.b4mContributions };
    const index = byName.get(pkg.name);
    if (index === undefined) {
      byName.set(pkg.name, packages.length);
      packages.push(candidate);
      continue;
    }
    const kept = packages[index];
    const [winner, loser] = pointsAtLink(repoRoot, pkg.name, entry.name) ? [candidate, kept] : [kept, candidate];
    packages[index] = winner;
    console.warn(
      `${LOG_PREFIX} skipping ${loser.dir}: package "${pkg.name}" already discovered, keeping ${winner.dir}`
    );
  }
  return packages;
}

/**
 * Overlay package names that opt into Next.js transpilation with `nextTranspile: true`.
 *
 * @param {string} [repoRoot]
 * @returns {string[]}
 */
export function listTranspilePackages(repoRoot = DEFAULT_REPO_ROOT) {
  return discoverPremiumPackages(repoRoot)
    .filter(pkg => pkg.contributions?.nextTranspile === true)
    .map(pkg => pkg.name);
}

/**
 * One line per discovered overlay: whether it opts into transpilation and how many runtime assets
 * it declares per target, so an overlay pin missing these manifest keys shows up in build logs.
 *
 * @param {string} [repoRoot]
 * @returns {string[]}
 */
export function summarizePremiumContributions(repoRoot = DEFAULT_REPO_ROOT) {
  return discoverPremiumPackages(repoRoot).map(pkg => {
    const assets = Array.isArray(pkg.contributions?.runtimeAssets) ? pkg.contributions.runtimeAssets : [];
    const counts = RUNTIME_ASSET_TARGETS.map(
      target =>
        `${target} ${assets.filter(asset => Array.isArray(asset?.targets) && asset.targets.includes(target)).length}`
    );
    const transpile = pkg.contributions?.nextTranspile === true ? 'yes' : 'no';
    return `${pkg.name}: nextTranspile ${transpile}, runtimeAssets ${counts.join(', ')}`;
  });
}

// `file` and `to` name one file in a package dir, public/ or a Lambda bundle root: a bare, non-dot
// name only, so neither can climb out nor shadow a dotfile such as the generated public/.gitignore.
function isPlainFileName(value) {
  return typeof value === 'string' && value !== '' && !value.startsWith('.') && !/[/\\]/.test(value);
}

// A bare npm package name. A relative or absolute specifier would let require.resolve reach any
// file on the build host.
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Contained by realpath, not just lexically, so a symlinked subdirectory cannot point outside.
function resolveFromDir(overlayDir, resolveFrom) {
  if (resolveFrom === undefined) return overlayDir;
  if (typeof resolveFrom !== 'string') return null;
  const dir = path.resolve(overlayDir, resolveFrom);
  if (!isInside(overlayDir, dir)) return null;
  let existing = dir;
  while (!existsSync(existing)) existing = path.dirname(existing);
  return isInside(realpathSync(overlayDir), realpathSync(existing)) ? dir : null;
}

function packageRootOf(entry, name) {
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    try {
      if (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name === name) return dir;
    } catch {
      // no or malformed package.json at this level
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Real path of `file` next to the resolved entry of `name`, or null when it is not installed, is
 * not a regular file, or (through a symlink) lies outside that package's own directory.
 */
function resolveAssetSource(name, file, searchPaths) {
  let entry;
  try {
    // Resolve the package entry rather than package.json: not every package exports ./package.json.
    entry = realpathSync(require.resolve(name, { paths: searchPaths }));
  } catch {
    return null;
  }
  const packageRoot = packageRootOf(entry, name);
  const candidate = path.join(path.dirname(entry), file);
  if (!packageRoot || !existsSync(candidate)) return null;
  const source = realpathSync(candidate);
  return isInside(realpathSync(packageRoot), source) && statSync(source).isFile() ? source : null;
}

/**
 * Runtime assets declared for `target`, resolved to absolute source paths. An overlay whose
 * declared package or file is not installed lands in `unresolved` with a warning; malformed
 * entries are skipped with a warning. No overlays -> both lists empty.
 *
 * @param {string} [repoRoot]
 * @param {'public' | 'lambda'} target
 * @returns {{
 *   resolved: { overlay: string, package: string, source: string, to: string }[],
 *   unresolved: { overlay: string, package: string }[],
 * }}
 */
export function resolveRuntimeAssets(repoRoot = DEFAULT_REPO_ROOT, target) {
  if (!RUNTIME_ASSET_TARGETS.includes(target)) {
    throw new Error(`${LOG_PREFIX} unknown runtime asset target: ${String(target)}`);
  }
  const resolved = [];
  const unresolved = [];
  const seenTo = new Set();

  for (const pkg of discoverPremiumPackages(repoRoot)) {
    const assets = pkg.contributions?.runtimeAssets;
    if (assets === undefined) continue;
    if (!Array.isArray(assets)) {
      console.warn(`${LOG_PREFIX} ${pkg.name}: runtimeAssets is not an array, ignoring it`);
      continue;
    }
    const overlayDir = path.join(repoRoot, 'packages/premium', pkg.dir);

    for (const asset of assets) {
      if (!asset || typeof asset !== 'object' || !Array.isArray(asset.targets)) {
        console.warn(`${LOG_PREFIX} ${pkg.name}: runtime asset without a targets array, skipping it`);
        continue;
      }
      if (!asset.targets.includes(target)) continue;

      const { package: assetPackage, file, to } = asset;
      const baseDir = resolveFromDir(overlayDir, asset.resolveFrom);
      const valid = typeof assetPackage === 'string' && PACKAGE_NAME.test(assetPackage);
      if (!valid || !isPlainFileName(file) || !isPlainFileName(to) || !baseDir) {
        console.warn(`${LOG_PREFIX} ${pkg.name}: invalid runtime asset ${JSON.stringify(asset)}, skipping it`);
        continue;
      }
      if (seenTo.has(to)) {
        console.warn(
          `${LOG_PREFIX} ${pkg.name}: runtime asset "${to}" is already declared for ${target}, keeping the first`
        );
        continue;
      }

      const source = resolveAssetSource(assetPackage, file, [
        baseDir,
        path.join(repoRoot, 'node_modules/.pnpm/node_modules'),
        path.join(repoRoot, 'apps/client'),
        repoRoot,
      ]);
      if (!source) {
        unresolved.push({ overlay: pkg.name, package: assetPackage });
        const missing = `${to} will be MISSING for ${target}`;
        console.warn(`${LOG_PREFIX} ${pkg.name}: ${file} from ${assetPackage} did not resolve - ${missing}`);
        continue;
      }
      seenTo.add(to);
      resolved.push({ overlay: pkg.name, package: assetPackage, source, to });
    }
  }
  return { resolved, unresolved };
}
