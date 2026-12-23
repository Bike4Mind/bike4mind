#!/usr/bin/env node
// Writes the sha256 hashes of the prebuilt app shell's inline scripts into the compiled proxy, for
// the CSP it sends (server/csp/shellScriptHashes.ts holds the placeholder this replaces).
//
// The proxy is compiled before Next.js renders the shell, so the hashes cannot be known at compile
// time. Every client route is served the same prebuilt HTML (next.config.mjs fallback rewrite); the
// other prerendered pages under server/app and server/pages (404, 500) are hashed too, since the
// proxy sends the header on their responses.
//
// OpenNext packages the standalone tree's copy of each compiled file, and `next start` the .next
// root's, so both are patched and both must hold the placeholder. Fails the build when a page has
// no inline script (the parser no longer matches Next's output), when the two trees' pages differ
// (including a page only one tree has), or when a tree has no placeholder left to replace.
//
// A self-host build (B4M_SELF_HOST=true) is skipped: proxy.ts sends no report-only policy there,
// and with the condition inlined at build time the compiler drops the placeholder with it.
//
// Usage: node injectShellScriptHashes.mjs [--standalone-next=<dir>] <path-to-.next-dir>
//   Run it first in postbuild, before dedupeServerChunks.mjs, so patched chunks are compared as shipped.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLACEHOLDER = '__B4M_SHELL_SCRIPT_HASHES__';

const SCRIPT_TAG = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const HAS_SRC = /\ssrc\s*=/i;

/** sha256 (base64) of each inline script's text, as the browser hashes it for CSP. */
export function inlineScriptHashes(html) {
  return [...html.matchAll(SCRIPT_TAG)]
    .filter(([, attributes]) => !HAS_SRC.test(attributes))
    .map(([, , body]) => crypto.createHash('sha256').update(body, 'utf8').digest('base64'));
}

function walk(dir, keep) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, keep);
    return keep(entry.name) ? [full] : [];
  });
}

const PAGE_ROOTS = ['app', 'pages'];

/** The prerendered pages under server/app and server/pages, keyed by their path below server. */
function prerenderedPages(nextDir) {
  const serverDir = path.join(nextDir, 'server');
  return new Map(
    PAGE_ROOTS.flatMap(root => walk(path.join(serverDir, root), name => name.endsWith('.html'))).map(file => [
      path.relative(serverDir, file),
      fs.readFileSync(file, 'utf8'),
    ])
  );
}

/** Replaces every placeholder in the tree's compiled server JavaScript; returns how many files changed. */
function patchServerFiles(nextDir, hashes) {
  let patched = 0;
  for (const file of walk(path.join(nextDir, 'server'), name => name.endsWith('.js'))) {
    const source = fs.readFileSync(file, 'utf8');
    if (!source.includes(PLACEHOLDER)) continue;
    fs.writeFileSync(file, source.replaceAll(PLACEHOLDER, hashes));
    patched += 1;
  }
  return patched;
}

export function injectShellScriptHashes({ nextDir, standaloneNextDir }) {
  const pages = prerenderedPages(nextDir);
  if (!pages.has(path.join('app', 'index.html')))
    throw new Error(`no prerendered shell at ${path.join(nextDir, 'server/app/index.html')}`);

  const hashes = new Set();
  for (const [page, html] of pages) {
    const pageHashes = inlineScriptHashes(html);
    if (pageHashes.length === 0)
      throw new Error(`${page} has no inline script: the shell no longer looks like Next.js output`);
    pageHashes.forEach(hash => hashes.add(hash));
  }

  const trees = [nextDir];
  if (standaloneNextDir && fs.existsSync(standaloneNextDir)) {
    const standalonePages = prerenderedPages(standaloneNextDir);
    for (const page of new Set([...pages.keys(), ...standalonePages.keys()])) {
      if (standalonePages.get(page) !== pages.get(page)) {
        throw new Error(`${page} differs between ${nextDir} and ${standaloneNextDir}`);
      }
    }
    trees.push(standaloneNextDir);
  }

  const value = [...hashes].sort().join(' ');
  for (const tree of trees) {
    if (patchServerFiles(tree, value) === 0) {
      throw new Error(`no ${PLACEHOLDER} in ${path.join(tree, 'server')}: the proxy would send no shell hashes`);
    }
  }
  return { hashes: [...hashes].sort(), pages: [...pages.keys()].sort(), trees };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.env.B4M_SELF_HOST === 'true') {
    console.log('injectShellScriptHashes: skipped, a self-host build sends no shell hashes');
    process.exit(0);
  }
  const args = process.argv.slice(2);
  const standaloneArg = args.find(arg => arg.startsWith('--standalone-next='));
  const nextDir = args.find(arg => !arg.startsWith('--'));
  if (!nextDir) {
    console.error('usage: injectShellScriptHashes.mjs [--standalone-next=<dir>] <path-to-.next-dir>');
    process.exit(2);
  }
  const result = injectShellScriptHashes({
    nextDir,
    standaloneNextDir: standaloneArg?.slice('--standalone-next='.length),
  });
  console.log(
    `injectShellScriptHashes: ${result.hashes.length} hashes from ${result.pages.join(', ')} into ${result.trees.join(', ')}`
  );
}
