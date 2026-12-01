#!/usr/bin/env node

// Runs the OpenNext build that sst.aws.Nextjs runs for apps/client, then fails if
// any Lambda bundle it emits is over Lambda's 250 MiB unzipped limit, or if a file
// the route traces list did not reach the server function.
//
// A deploy is otherwise the first thing to run this build, inside `sst deploy`,
// after every infra resource the Nextjs component depends on has been created.
// `next build` reads no `Resource.*` value, so it needs no SST_RESOURCE_* env and
// no AWS credentials, and runs here without a stage.
//
// The command is the `buildCommand` infra/web.ts sets, built by the same function
// (scripts/opennext-build-command.mjs) from the version pinned in infra/web.ts, so
// the two cannot drift.
//
// Env a deploy sets that this build does not mirror: ENABLE_SOURCE_MAPS only turns on
// browser source maps (static assets, not a Lambda bundle), and the *_BUCKET_NAME vars
// only feed images.remotePatterns hostnames in next.config.mjs. Neither moves the
// Lambda bundle sizes this script checks.
//
// Usage: pnpm turbo:core:build && node scripts/check-opennext-build.mjs

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packagedRouteFiles } from '../apps/client/scripts/pruneServerTrace.mjs';
import { openNextBuildCommand } from './opennext-build-command.mjs';

export { openNextBuildCommand };

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'apps/client');

export const LAMBDA_UNZIPPED_LIMIT_BYTES = 250 * 1024 * 1024;

const OPEN_NEXT_VERSION_PATTERN = /\bopenNextVersion\s*[:=]\s*(['"`])([^'"`\n]+)\1/g;

export function parseOpenNextVersion(source) {
  const versions = [...source.matchAll(OPEN_NEXT_VERSION_PATTERN)].map(match => match[2]);
  if (versions.length !== 1) {
    throw new Error(
      `Expected exactly one string-literal \`openNextVersion = '<x.y.z>'\` in infra/web.ts, found ${versions.length}. ` +
        'If the pin moved (e.g. into a constant), update OPEN_NEXT_VERSION_PATTERN in scripts/check-opennext-build.mjs.'
    );
  }
  return versions[0];
}

// Mirrors what sst 4.17.1 zips (Function createZipAsset in
// platform/src/components/aws/function.ts): glob("**") without `follow`, then archiver
// (6.0.1) lstat()s each match and stores every symlink as a link entry, so a symlinked
// directory adds nothing to the unzipped size. A symlinked file is counted here at its
// target's size, which can only over-report against that zip: the guard may fail a
// bundle that would fit, never pass one that would not.
// Directory and dangling links are skipped and reported so a mostly-link bundle cannot
// read as small without anyone noticing.
export function bundleSize(dir) {
  let bytes = 0;
  let files = 0;
  let directoryLinks = 0;
  let brokenLinks = 0;
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const stat = fs.statSync(full, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          bytes += stat.size;
          files++;
        } else if (!stat) {
          brokenLinks++;
        } else if (stat.isDirectory()) {
          directoryLinks++;
        }
      }
    }
  };
  walk(dir);
  return { bytes, files, directoryLinks, brokenLinks };
}

export function lambdaBundles(output) {
  const bundles = [];
  for (const [name, origin] of Object.entries(output.origins ?? {})) {
    if (origin?.bundle) bundles.push({ name, bundle: origin.bundle });
  }
  for (const [name, fn] of Object.entries(output.additionalProps ?? {})) {
    if (fn?.bundle) bundles.push({ name, bundle: fn.bundle });
  }
  return bundles;
}

export function hasDefaultBundle(bundles) {
  return bundles.some(({ name }) => name === 'default');
}

// `sizes` is [{ name, bytes }]. The limit is inclusive: a bundle of exactly `limit` bytes fits.
export function findOversized(sizes, limit = LAMBDA_UNZIPPED_LIMIT_BYTES) {
  return sizes.filter(({ bytes }) => bytes > limit);
}

// What OpenNext leaves out of a server function whatever the traces say: EXCLUDED_PACKAGES and the
// non-Linux platform filter in its build/copyTracedFiles.ts, as of the version infra/web.ts pins.
const OPEN_NEXT_NEVER_COPIES = [
  /\/node_modules\/(?:caniuse-lite|sharp|@img|typescript|next\/dist\/compiled\/(?:babel|babel-packages|amphtml-validator))(?:\/|$)/,
  /\/node_modules\/(?:@[^/]+\/)?(?:[^/]+-)?(?:darwin|win32|freebsd)-[^/]+\//,
];

// `files` are traced paths relative to the app's .next directory, and may climb out of it.
// The postbuild trace prune keeps each traced file in one route trace only, which is safe while
// OpenNext reads every route trace into this one function. A file listed here and absent from the
// bundle means that stopped being true, and the route that needs it would fail at request time.
export function missingTracedFiles({ files, standaloneNextDir, bundleNextDir }) {
  const missing = [];
  for (const file of files) {
    if (OPEN_NEXT_NEVER_COPIES.some(pattern => pattern.test(`/${file}`))) continue;
    // OpenNext copies from the standalone tree and skips what is not a file or link there.
    const source = fs.lstatSync(path.join(standaloneNextDir, file), { throwIfNoEntry: false });
    if (!source || source.isDirectory()) continue;
    if (!fs.lstatSync(path.join(bundleNextDir, file), { throwIfNoEntry: false })) missing.push(file);
  }
  return missing;
}

const INIT_IMPORT_PATTERN = /outer:await import\("\.\/([^"/]+)"\)/g;

export function parseInitImport(source) {
  const files = [...source.matchAll(INIT_IMPORT_PATTERN)].map(match => match[1]);
  if (files.length !== 1) {
    throw new Error(
      `Expected exactly one \`outer:await import("./<file>")\` in infra/nextServerInit.ts, found ${files.length}. ` +
        'If the init import changed shape, update INIT_IMPORT_PATTERN in scripts/check-opennext-build.mjs.'
    );
  }
  return files[0];
}

// SST's wrapper imports the handler's base name plus the first of .js/.mjs/.cjs present (buildHandlerWrapper in
// platform function.ts); the init import in infra/nextServerInit.ts must name that same file, or every init fails.
export function serverInitImportProblem(origin, bundleDir, initImport) {
  const { name } = path.posix.parse(initImport);
  const expectedHandler = `${name}.handler`;
  const fix = 'Point the import in infra/nextServerInit.ts at the new handler file.';
  if (origin?.handler !== expectedHandler) {
    return `the default server function's handler is "${origin?.handler}", but infra/nextServerInit.ts imports ./${initImport} during Lambda init, which needs "${expectedHandler}". ${fix}`;
  }
  const sstFile = ['.js', '.mjs', '.cjs']
    .map(ext => name + ext)
    .find(file => fs.existsSync(path.join(bundleDir, file)));
  if (!sstFile) {
    return `${initImport}, which infra/nextServerInit.ts imports during Lambda init, is missing from the default server bundle. ${fix}`;
  }
  if (sstFile !== initImport) {
    return `SST's wrapper will import ./${sstFile} from the default server bundle, but infra/nextServerInit.ts imports ./${initImport} during Lambda init. ${fix}`;
  }
  return undefined;
}

const mib = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

// Returns the process exit code so every outcome leaves through the one exit below.
function main() {
  const version = parseOpenNextVersion(fs.readFileSync(path.join(repoRoot, 'infra/web.ts'), 'utf8'));
  const command = openNextBuildCommand(version);
  const initImport = parseInitImport(fs.readFileSync(path.join(repoRoot, 'infra/nextServerInit.ts'), 'utf8'));

  fs.rmSync(path.join(appDir, '.open-next'), { recursive: true, force: true });

  console.log(`Running in apps/client: ${command}`);
  const started = Date.now();
  const result = spawnSync(command, {
    cwd: appDir,
    shell: true,
    stdio: 'inherit',
    env: {
      ...process.env,
      SST: '1',
      CI: 'true',
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_OPTIONS: '--max-old-space-size=12288',
      // A deploy sets this from the router URL, which does not exist before the
      // stage does. Any absolute URL exercises the same next.config.mjs path.
      NEXT_PUBLIC_CDN_URL: 'https://cdn.example.invalid',
    },
  });
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  if (result.status !== 0) {
    console.error(`\nERROR: OpenNext build failed after ${elapsed}s (exit ${result.status ?? result.signal}).`);
    return 1;
  }
  console.log(`\nOpenNext build finished in ${elapsed}s`);

  const outputFile = path.join(appDir, '.open-next/open-next.output.json');
  const output = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
  const bundles = lambdaBundles(output);
  if (!hasDefaultBundle(bundles)) {
    console.error('ERROR: open-next.output.json lists no default server function bundle.');
    return 1;
  }

  const defaultBundle = path.join(appDir, bundles.find(({ name }) => name === 'default').bundle);
  const initProblem = serverInitImportProblem(output.origins?.default, defaultBundle, initImport);
  if (initProblem) {
    console.error(`ERROR: ${initProblem}`);
    return 1;
  }
  console.log(`OK: the default server handler file is ${initImport}, which infra/nextServerInit.ts loads during init`);

  const sizes = bundles.map(({ name, bundle }) => ({
    name,
    bundle,
    ...bundleSize(path.join(appDir, bundle)),
  }));
  const oversized = findOversized(sizes);
  for (const size of sizes) {
    const { name, bundle, bytes, files, directoryLinks, brokenLinks } = size;
    const flag = oversized.includes(size) ? 'OVER ' : 'ok   ';
    console.log(
      `${flag} ${name.padEnd(24)} ${mib(bytes).padStart(10)}  ${files} files, ${directoryLinks} dir links skipped, ${brokenLinks} broken links  ${bundle}`
    );
  }

  if (oversized.length) {
    console.error(
      `\nERROR: ${oversized.length} bundle(s) exceed Lambda's ${mib(LAMBDA_UNZIPPED_LIMIT_BYTES)} unzipped limit, so the deploy would fail to create the function.`
    );
    return 1;
  }
  console.log(`\nOK: every bundle is under ${mib(LAMBDA_UNZIPPED_LIMIT_BYTES)} unzipped`);

  const packagePath = path.relative(repoRoot, appDir);
  const standaloneNextDir = path.join(appDir, '.next/standalone', packagePath, '.next');
  const traced = packagedRouteFiles(path.join(appDir, '.next'), standaloneNextDir);
  const missing = missingTracedFiles({
    files: traced,
    standaloneNextDir,
    bundleNextDir: path.join(appDir, sizes.find(({ name }) => name === 'default').bundle, packagePath, '.next'),
  });
  if (missing.length) {
    console.error(
      `\nERROR: ${missing.length} of ${traced.size} files the route traces list are not in the default server function, e.g.:\n` +
        missing
          .slice(0, 10)
          .map(file => `  ${file}`)
          .join('\n')
    );
    return 1;
  }
  console.log(`OK: all ${traced.size} files the route traces list are in the default server function`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let exitCode;
  try {
    exitCode = main();
  } catch (error) {
    console.error(error.message ?? error);
    exitCode = 1;
  }
  process.exit(exitCode);
}
