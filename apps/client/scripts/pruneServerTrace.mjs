#!/usr/bin/env node
// Drops files the Next server never loads from the build's .nft.json traces, so the hosted
// server function stops shipping them.
//
// OpenNext's copyTracedFiles builds the Lambda from the `files` lists of `<.next>/**/*.nft.json`
// and copies nothing else, so a path removed here never reaches the deployment package. Unlike
// next.config.mjs's outputFileTracingExcludes, which Turbopack applies to every build's traces,
// this leaves the .next/standalone tree alone; the container build copies that tree as is.
//
// Every entry is a package the server reaches only through a lazy import() of a code path that
// never runs in this function, or a part of a package its entry point never reads. Removing a
// file that IS loaded fails at that import with MODULE_NOT_FOUND, not at boot, so each entry
// names what it relies on.
//
// Usage: node pruneServerTrace.mjs [--if-standalone] [--standalone-next=<dir>] <path-to-.next-dir>
//   --if-standalone: no-op when <.next>/standalone is absent (a plain `next build`, which OpenNext
//   never packages), so the postbuild hook can run unconditionally.
//   --standalone-next=<dir>: the app's .next directory inside the standalone tree. When given,
//   a file that several route traces list stays in one of them only (see pruneServerTrace).
//   Run it after pruneTestRoutes.mjs: a test route still in that tree could be the one that keeps
//   a file, and OpenNext never reads its trace once the route is deleted.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The one isolated-vm prebuild the hosted server function loads: linux x86_64 (SST's default
 * server architecture; infra/web.ts sets none) on nodejs24.x (NODE_MODULE_VERSION 137), glibc
 * (AL2023). Must stay in sync with the `server` block in infra/web.ts;
 * packages/scripts/src/pruneServerTrace.test.ts fails when they drift.
 */
export const HOSTED_SERVER_RUNTIME = 'nodejs24.x';
export const HOSTED_SERVER_PREBUILD = 'linux-x64/isolated-vm.abi137.glibc.node';

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const PRUNED_TRACE_PATTERNS = [
  // Browser automation runs only in a separate queue worker Lambda that installs its own copy
  // (infra/queues.ts). The server traces it because a shared module names it in a lazy import();
  // next's optional @playwright/test peer pulls in a second version. About 23 MB together.
  /\/node_modules\/(?:playwright|playwright-core|@playwright\/[^/]+)(?:\/|$)/,
  // tiktoken's node entry (tiktoken.cjs) reads only tiktoken_bg.wasm, which embeds every
  // encoding's ranks. lite/ is the `tiktoken/lite` entry point and encoders/ the rank files it is
  // fed; nothing here imports either. About 18 MB.
  /\/node_modules\/tiktoken\/(?:encoders|lite)(?:\/|$)/,
  // Publish-time React transpilation runs in the reactArtifactTranspiler Lambda
  // (infra/reactArtifactTranspiler.ts); the server reaches @babel/standalone only through the lazy
  // in-process fallback in packages/server-utils/src/services/publish/reactBundleRunner.ts, which a
  // hosted runtime never takes. next.config.mjs keeps it external so it is traced as a package
  // here. About 4.3 MB.
  /\/node_modules\/@babel\/standalone(?:-[0-9a-f]+)?(?:\/|$)/,
  // isolated-vm IS loaded here (the REPL sandbox routes), but node-gyp-build picks exactly one
  // prebuild for the running platform and ABI. next.config.mjs includes every linux glibc
  // prebuild because the self-host image (which copies the untouched standalone tree) may be
  // either arch; this function only ever loads the one matching HOSTED_SERVER_PREBUILD.
  // About 3.2 MB on a linux build. The optional hash suffix is Turbopack's alias for externals.
  new RegExp(`/node_modules/isolated-vm(?:-[0-9a-f]+)?/prebuilds/(?!${escapeRegExp(HOSTED_SERVER_PREBUILD)}$)`),
];

/** True when a traced path (relative to its .nft.json, any separator) must not ship. */
export function isPrunedTracePath(tracedPath) {
  const normalized = `/${tracedPath.split(path.sep).join('/')}`;
  return PRUNED_TRACE_PATTERNS.some(pattern => pattern.test(normalized));
}

// Skipped at the .next root only, so a route directory that happens to share one of these names
// is still pruned. The standalone tree is a copy Next already made; OpenNext reads its traces
// from the .next root, not from there.
const SKIPPED_ROOT_DIRS = new Set(['standalone', 'cache']);

function findTraceFiles(dir, isRoot = true) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!(isRoot && SKIPPED_ROOT_DIRS.has(entry.name))) found.push(...findTraceFiles(full, false));
    } else if (entry.isFile() && entry.name.endsWith('.nft.json')) found.push(full);
  }
  return found;
}

const TRACE_SUFFIX = '.nft.json';

/**
 * True for the trace of a route OpenNext packages into the server function: it packages every
 * compiled page and route handler it finds in the standalone tree, and reads each one's trace.
 * Anything else (the server's own trace, instrumentation, a route already deleted from the
 * standalone tree) may never be read, so it must not be the only trace left listing a file.
 */
export function isPackagedRouteTrace(relativeTrace, standaloneNextDir) {
  const parts = relativeTrace.split(path.sep);
  const name = parts[parts.length - 1];
  if (parts[0] !== 'server' || !name.endsWith(`.js${TRACE_SUFFIX}`)) return false;
  const isRoute =
    parts[1] === 'pages' ||
    (parts[1] === 'app' && (name === `page.js${TRACE_SUFFIX}` || name === `route.js${TRACE_SUFFIX}`));
  return isRoute && fs.existsSync(path.join(standaloneNextDir, relativeTrace.slice(0, -TRACE_SUFFIX.length)));
}

// A path Next would not write: a `.` or `..` segment after the leading `../` run, an empty segment
// or a backslash. Those take the general route through path.join.
const UNUSUAL_TRACED_PATH = /\.\/|\/\/|\\|(?:^|\/)\.{0,2}$/;

/**
 * Where a traced path points, relative to the .next root, so the same file reached from two trace
 * directories gets one key. Most traced paths climb out of .next (`../` more times than the trace
 * is deep), which path.join handles at about three times the cost of doing it by hand here.
 */
export function tracedFileKey(traceDirParts, tracedPath) {
  let offset = 0;
  while (tracedPath.startsWith('../', offset)) offset += 3;
  const rest = tracedPath.slice(offset);
  if (UNUSUAL_TRACED_PATH.test(rest))
    return path
      .join(...traceDirParts, tracedPath)
      .split(path.sep)
      .join('/');
  const depth = traceDirParts.length - offset / 3;
  return (depth > 0 ? `${traceDirParts.slice(0, depth).join('/')}/` : '../'.repeat(-depth)) + rest;
}

/**
 * Rewrites every trace under nextDir in place and returns what it dropped.
 *
 * With `standaloneNextDir`, a file also stays in only the first packaged route trace that lists
 * it. OpenNext resolves every entry of every route trace before it copies anything, and the
 * routes list the same shared files thousands of times over, so that loop is most of its server
 * function step. The set of files it copies is the union of those traces, which this keeps.
 * It relies on one server function taking every route (apps/client/open-next.config.ts splits
 * none off); scripts/check-opennext-build.mjs fails if a traced file goes missing from it.
 */
export function pruneServerTrace(nextDir, { standaloneNextDir } = {}) {
  let traces = 0;
  let removed = 0;
  let routeTraces = 0;
  let repeated = 0;
  const kept = new Set();
  const pruned = new Set();
  // Sorted: which trace keeps a shared file must not depend on directory listing order.
  for (const traceFile of findTraceFiles(nextDir).sort()) {
    const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
    if (!Array.isArray(trace.files)) throw new Error(`${traceFile}: no "files" array`);
    const relativeTrace = path.relative(nextDir, traceFile);
    let files;
    if (standaloneNextDir && isPackagedRouteTrace(relativeTrace, standaloneNextDir)) {
      routeTraces++;
      const traceDirParts = path.dirname(relativeTrace).split(path.sep);
      files = [];
      for (const file of trace.files) {
        const key = tracedFileKey(traceDirParts, file);
        if (kept.has(key)) repeated++;
        else if (pruned.has(key)) removed++;
        else if (isPrunedTracePath(file)) {
          pruned.add(key);
          removed++;
        } else {
          kept.add(key);
          files.push(file);
        }
      }
    } else {
      files = trace.files.filter(file => !isPrunedTracePath(file));
      removed += trace.files.length - files.length;
    }
    traces++;
    if (files.length === trace.files.length) continue;
    fs.writeFileSync(traceFile, JSON.stringify({ ...trace, files }));
  }
  return { traces, removed, routeTraces, repeated };
}

/**
 * Every file the packaged route traces list, keyed as tracedFileKey does. Read after the build
 * by scripts/check-opennext-build.mjs to prove each one reached the server function.
 */
export function packagedRouteFiles(nextDir, standaloneNextDir) {
  const keys = new Set();
  for (const traceFile of findTraceFiles(nextDir)) {
    const relativeTrace = path.relative(nextDir, traceFile);
    if (!isPackagedRouteTrace(relativeTrace, standaloneNextDir)) continue;
    const traceDirParts = path.dirname(relativeTrace).split(path.sep);
    for (const file of JSON.parse(fs.readFileSync(traceFile, 'utf8')).files)
      keys.add(tracedFileKey(traceDirParts, file));
  }
  return keys;
}

// realpath: a symlinked invocation path would otherwise skip the CLI and prune nothing, silently.
const invokedPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
if (import.meta.url === pathToFileURL(invokedPath).href) {
  const args = process.argv.slice(2);
  const nextDir = args.find(arg => !arg.startsWith('--'));
  const standaloneFlag = '--standalone-next=';
  const standaloneNextDir = args.find(arg => arg.startsWith(standaloneFlag))?.slice(standaloneFlag.length);
  if (args.includes('--if-standalone') && nextDir && !fs.existsSync(path.join(nextDir, 'standalone'))) {
    console.log(`pruneServerTrace: no standalone output under ${nextDir}, nothing to prune`);
    process.exit(0);
  }
  if (!nextDir || !fs.existsSync(path.join(nextDir, 'server'))) {
    console.error(
      'usage: pruneServerTrace.mjs [--if-standalone] [--standalone-next=<dir>] <.next dir containing server/>'
    );
    process.exit(1);
  }
  if (standaloneNextDir !== undefined && !fs.existsSync(path.join(standaloneNextDir, 'server'))) {
    console.error(`pruneServerTrace: --standalone-next=${standaloneNextDir} has no server/ directory`);
    process.exit(1);
  }
  const { traces, removed, routeTraces, repeated } = pruneServerTrace(nextDir, { standaloneNextDir });
  // Zero traces means the layout moved and this silently stopped doing anything: fail instead.
  if (traces === 0) {
    console.error(`pruneServerTrace: no .nft.json traces under ${nextDir}`);
    process.exit(1);
  }
  if (standaloneNextDir !== undefined && routeTraces === 0) {
    console.error(`pruneServerTrace: no trace under ${nextDir} belongs to a route in ${standaloneNextDir}`);
    process.exit(1);
  }
  console.log(`pruneServerTrace: removed ${removed} traced paths across ${traces} traces`);
  if (standaloneNextDir !== undefined) {
    console.log(
      `pruneServerTrace: dropped ${repeated} repeats of a file another route trace keeps, across ${routeTraces} route traces`
    );
  }
}
