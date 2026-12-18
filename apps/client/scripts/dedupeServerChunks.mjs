#!/usr/bin/env node
// Collapses byte-identical Turbopack server chunks into one file each, so the hosted server
// function stops shipping the same code under several names (about 19 MiB of it on a deployed
// build).
//
// Turbopack writes some chunks more than once under different names, and every route that names
// a copy loads it with `R.c("server/chunks/<name>")`. The runtime (chunks/[turbopack]_runtime.js)
// keeps one process-wide module factory map keyed by module id and a loaded-chunk set keyed by
// path, so two identical copies only register the same factories twice. Pointing every reference
// at one copy changes nothing the server runs.
//
// OpenNext's copyTracedFiles reads the `.nft.json` traces from the .next root and copies the files
// they list from the standalone tree. So this rewrites chunk references in the standalone server
// tree, deletes the copies there, and points the .next traces at the file that stays. The .next
// root's own compiled files are left alone: nothing packages them.
//
// Copies are merged only within one directory, since a chunk may resolve relative requires from
// where it sits. Rewriting a reference can make two more chunks identical, so it repeats until
// nothing changes.
//
// Usage: node dedupeServerChunks.mjs [--if-standalone] --standalone-next=<dir> <path-to-.next-dir>
//   --if-standalone: no-op when <.next>/standalone is absent (a plain `next build`).
//   Run it after pruneTestRoutes.mjs and before pruneServerTrace.mjs, so the trace pass keys every
//   chunk by the name that ships.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// A chunk path as routes, chunks and traces spell it: `server/chunks/x.js`, `../../chunks/ssr/x.js`,
// or `chunks/x.js` from a trace beside server/chunks. The match is the path below server/, the key
// every map here uses. Client chunks (`static/chunks/...`) are never server chunks.
const CHUNK_REFERENCE = /(?<=^|[/"'`])(?<!static\/)(chunks\/(?:[^"'`\s/\\]+\/)*[^"'`\s/\\]+\.js)(?![\w.-])/g;

const REWRITTEN_EXTENSIONS = new Set(['.js', '.json']);

// Directories at the .next root (only there) holding no trace OpenNext reads.
const SKIPPED_ROOT_DIRS = new Set(['standalone', 'cache']);

function walkFiles(dir, skippedDirs = new Set()) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDirs.has(entry.name)) found.push(...walkFiles(full));
    } else if (entry.isFile()) found.push(full);
  }
  return found;
}

const traceFiles = nextDir => walkFiles(nextDir, SKIPPED_ROOT_DIRS).filter(file => file.endsWith('.nft.json'));

/**
 * The compiled entries directly in the .next root's server/ (instrumentation.js, middleware.js).
 * OpenNext copies one from there into the standalone tree when Next did not put it there, so its
 * chunk references must name the copy that ships too.
 */
function rootServerEntries(nextDir) {
  const dir = path.join(nextDir, 'server');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => path.join(dir, entry.name));
}

const toPosix = file => file.split(path.sep).join('/');

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Maps each redundant chunk (path below server/) to the copy that stays: the first name, sorted,
 * of the identical chunks in its directory. Sorted so the kept name never depends on listing order.
 */
export function findDuplicateChunks(serverDir, chunkKeys) {
  const groups = new Map();
  for (const key of [...chunkKeys].sort()) {
    const groupKey = `${path.posix.dirname(key)}\0${hashFile(path.join(serverDir, key))}`;
    const group = groups.get(groupKey);
    if (group) group.push(key);
    else groups.set(groupKey, [key]);
  }
  const canonical = new Map();
  for (const [kept, ...copies] of groups.values()) for (const copy of copies) canonical.set(copy, kept);
  return canonical;
}

/** Replaces every reference to a key of `canonical` in `text`; returns the text unchanged if none. */
export function rewriteChunkReferences(text, canonical) {
  return text.replace(CHUNK_REFERENCE, reference => canonical.get(reference) ?? reference);
}

const referencingFiles = serverDir => walkFiles(serverDir).filter(file => REWRITTEN_EXTENSIONS.has(path.extname(file)));

function rewriteFiles(files, canonical) {
  let rewritten = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const next = rewriteChunkReferences(text, canonical);
    if (next === text) continue;
    fs.writeFileSync(file, next);
    rewritten++;
  }
  return rewritten;
}

/**
 * Points every .nft.json trace under nextDir (skipping its standalone/ and cache/) at the chunk
 * that stays, and drops a path the trace then lists twice.
 */
export function rewriteTraces(nextDir, canonical) {
  let traces = 0;
  for (const file of traceFiles(nextDir)) {
    const trace = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(trace.files)) throw new Error(`${file}: no "files" array`);
    const files = [...new Set(trace.files.map(traced => rewriteChunkReferences(traced, canonical)))];
    if (files.length === trace.files.length && files.every((traced, i) => traced === trace.files[i])) continue;
    fs.writeFileSync(file, JSON.stringify({ ...trace, files }));
    traces++;
  }
  return traces;
}

/**
 * Fails the build when any file still names a deleted chunk. OpenNext only logs a file it cannot
 * copy, so a reference spelled in a way CHUNK_REFERENCE misses would otherwise reach the Lambda and
 * fail there with MODULE_NOT_FOUND.
 */
const PATH_END = new Set(['"', "'", '`', ' ', '\t', '\n', '\r', '\\']);
const NAME_END = new Set([...PATH_END, '/']);
const NAME_CONTINUES = /[\w.-]/;
const CLIENT_CHUNK = /(?:^|\/)static\/chunks\//;

function startOf(text, end, stops) {
  let start = end;
  while (start > 0 && !stops.has(text[start - 1])) start--;
  return start;
}

/**
 * Every `.js` path in `text` whose file name is in `names`, however the path before it is spelled.
 * A linear scan: a regex with an unbounded prefix retries from every character of a minified line.
 */
function pathsNaming(text, names) {
  const found = [];
  for (let at = text.indexOf('.js'); at !== -1; at = text.indexOf('.js', at + 3)) {
    const end = at + 3;
    if (end < text.length && NAME_CONTINUES.test(text[end])) continue;
    if (!names.has(text.slice(startOf(text, at, NAME_END), end))) continue;
    found.push(text.slice(startOf(text, at, PATH_END), end));
  }
  return found;
}

function assertNoReferenceTo(removed, files) {
  const removedNames = new Set([...removed.keys()].map(copy => path.posix.basename(copy)));
  const dangling = [];
  for (const file of files) {
    for (const reference of pathsNaming(fs.readFileSync(file, 'utf8'), removedNames)) {
      if (!CLIENT_CHUNK.test(reference)) dangling.push(`${file}: ${reference}`);
    }
  }
  if (dangling.length) {
    throw new Error(`dedupeServerChunks: deleted chunks are still referenced:\n${dangling.slice(0, 10).join('\n')}`);
  }
}

/**
 * Collapses identical chunks under `<standaloneNextDir>/server/chunks` and rewrites the traces under
 * nextDir to match. Returns the copies removed, their bytes, and the passes it took.
 */
export function dedupeServerChunks(nextDir, standaloneNextDir) {
  const serverDir = path.join(standaloneNextDir, 'server');
  const chunksDir = path.join(serverDir, 'chunks');
  const chunkKeys = new Set(
    walkFiles(chunksDir)
      .filter(file => file.endsWith('.js'))
      .map(file => toPosix(path.relative(serverDir, file)))
  );
  // Every copy ever removed, resolved to the chunk that finally stays, for the single trace pass.
  const removed = new Map();
  let bytes = 0;
  let passes = 0;
  for (;;) {
    const canonical = findDuplicateChunks(serverDir, chunkKeys);
    if (canonical.size === 0) break;
    passes++;
    rewriteFiles(referencingFiles(serverDir), canonical);
    for (const [copy, kept] of canonical) {
      const file = path.join(serverDir, copy);
      bytes += fs.statSync(file).size;
      fs.rmSync(file);
      chunkKeys.delete(copy);
      removed.set(copy, kept);
    }
    // A copy removed in an earlier pass may point at one removed in this pass.
    for (const [copy, kept] of removed) removed.set(copy, canonical.get(kept) ?? kept);
  }
  if (removed.size === 0) return { removed: 0, bytes, passes, traces: 0, chunks: chunkKeys.size };
  const traces = rewriteTraces(nextDir, removed);
  rewriteFiles(rootServerEntries(nextDir), removed);
  assertNoReferenceTo(removed, [...referencingFiles(serverDir), ...traceFiles(nextDir), ...rootServerEntries(nextDir)]);
  return { removed: removed.size, bytes, passes, traces, chunks: chunkKeys.size };
}

// realpath: a symlinked invocation path would otherwise skip the CLI and do nothing, silently.
const invokedPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
if (import.meta.url === pathToFileURL(invokedPath).href) {
  const args = process.argv.slice(2);
  const nextDir = args.find(arg => !arg.startsWith('--'));
  const standaloneFlag = '--standalone-next=';
  const standaloneNextDir = args.find(arg => arg.startsWith(standaloneFlag))?.slice(standaloneFlag.length);
  if (args.includes('--if-standalone') && nextDir && !fs.existsSync(path.join(nextDir, 'standalone'))) {
    console.log(`dedupeServerChunks: no standalone output under ${nextDir}, nothing to dedupe`);
    process.exit(0);
  }
  if (!nextDir || !standaloneNextDir || !fs.existsSync(path.join(standaloneNextDir, 'server', 'chunks'))) {
    console.error(
      'usage: dedupeServerChunks.mjs [--if-standalone] --standalone-next=<dir with server/chunks/> <.next dir>'
    );
    process.exit(1);
  }
  const { removed, bytes, passes, traces, chunks } = dedupeServerChunks(nextDir, standaloneNextDir);
  console.log(
    `dedupeServerChunks: removed ${removed} identical chunks (${(bytes / 1048576).toFixed(1)} MiB) in ${passes} passes, ${chunks} left; rewrote ${traces} traces`
  );
}
