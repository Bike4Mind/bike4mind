#!/usr/bin/env node
// Fails when non-test source passes the deprecated Mongoose `new: true|false` option in the options
// argument (third argument) of findOneAndUpdate / findByIdAndUpdate / findOneAndReplace. Mongoose 9
// warns on it at error level; use `returnDocument: 'after' | 'before'`.
//
// Only a literal `new:` key at the top level of that options object is flagged, so unrelated objects
// with a `new` key (UI state maps, `$set: { new: true }` update payloads) pass. An options object
// held in a variable is not followed. Comments and string contents are ignored.
//
// Runs from repo-guards.sh (CI, `pnpm verify`, pre-push) and the husky pre-commit, which passes
// --staged to check the index instead of the working tree.
//
// Usage: check-no-mongoose-new-option.mjs [--staged]

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CALL_PATTERN = /\b(?:findOneAndUpdate|findByIdAndUpdate|findOneAndReplace)\s*(?:<[^()]*>)?\s*\(/g;
const NEW_OPTION_PATTERN = /^new\s*:\s*(?:true|false)(?![A-Za-z0-9_$])/;
const OPENERS = '([{';
const CLOSERS = ')]}';

/** Index just past the string, template or comment starting at `index`, or `index` when there is none. */
function skipLiteral(source, index) {
  const char = source[index];
  if (char === '/' && source[index + 1] === '/') {
    const end = source.indexOf('\n', index);
    return end === -1 ? source.length : end;
  }
  if (char === '/' && source[index + 1] === '*') {
    const end = source.indexOf('*/', index + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (char === "'" || char === '"' || char === '`') {
    let cursor = index + 1;
    while (cursor < source.length && source[cursor] !== char) cursor += source[cursor] === '\\' ? 2 : 1;
    return cursor + 1;
  }
  return index;
}

/**
 * `source` with every comment and the inside of every string or template replaced by spaces
 * (newlines and quote marks kept), so calls named in comments or example strings never match.
 */
function blankLiterals(source) {
  let result = '';
  for (let index = 0; index < source.length; ) {
    const skipped = skipLiteral(source, index);
    if (skipped === index) {
      result += source[index];
      index += 1;
      continue;
    }
    const chunk = source.slice(index, skipped);
    const isComment = chunk[0] === '/';
    const blanked = chunk.replace(/[^\n]/g, ' ');
    result += isComment ? blanked : `${chunk[0]}${blanked.slice(1, -1)}${chunk.at(-1)}`;
    index = skipped;
  }
  return result;
}

/**
 * Splits the call whose `(` is at `openIndex` into its top-level arguments.
 * Returns `[start, end)` offsets per argument, or null when the call never closes.
 */
function splitArguments(source, openIndex) {
  const args = [];
  let depth = 0;
  let argStart = openIndex + 1;
  for (let index = openIndex; index < source.length; ) {
    const skipped = skipLiteral(source, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    const char = source[index];
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) {
      depth -= 1;
      if (depth === 0) {
        args.push([argStart, index]);
        return args;
      }
    } else if (char === ',' && depth === 1) {
      args.push([argStart, index]);
      argStart = index + 1;
    }
    index += 1;
  }
  return null;
}

/** Offset of a top-level `new: <boolean>` key inside the object literal `text`, or -1. */
function findTopLevelNewKey(text) {
  let depth = 0;
  for (let index = 0; index < text.length; ) {
    const skipped = skipLiteral(text, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    const char = text[index];
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) depth -= 1;
    else if (depth === 1 && char === 'n' && !/[A-Za-z0-9_$.]/.test(text[index - 1] ?? '')) {
      if (NEW_OPTION_PATTERN.test(text.slice(index))) return index;
    }
    index += 1;
  }
  return -1;
}

/** 1-based line numbers of every deprecated `new` option found in `source`. */
export function findNewOptionLines(rawSource) {
  const source = blankLiterals(rawSource);
  const lines = [];
  for (const call of source.matchAll(CALL_PATTERN)) {
    const args = splitArguments(source, call.index + call[0].length - 1);
    const options = args?.[2];
    if (!options) continue;
    const offset = findTopLevelNewKey(source.slice(options[0], options[1]));
    if (offset === -1) continue;
    const position = options[0] + offset;
    lines.push(source.slice(0, position).split('\n').length);
  }
  return lines;
}

const SOURCE_PATHSPEC = ['*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.jsx', '*.mjs', '*.cjs'];
const TEST_EXCLUDES = [
  ':(exclude,glob)**/*.test.*',
  ':(exclude,glob)**/*.spec.*',
  ':(exclude,glob)**/__tests__/**',
  ':(exclude,glob)**/__test__/**',
];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function main() {
  const staged = process.argv[2] === '--staged';
  if (process.argv.length > 2 && !staged) {
    console.error('usage: check-no-mongoose-new-option.mjs [--staged]');
    process.exit(2);
  }
  process.chdir(git(['rev-parse', '--show-toplevel']).trim());

  // Staged mode reads only the files in the commit; the full-tree run reads the working copy.
  const listing = staged
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
    : ['ls-files', '-z'];
  const paths = git([...listing, '--', ...SOURCE_PATHSPEC, ...TEST_EXCLUDES])
    .split('\0')
    .filter(Boolean);
  const violations = [];
  for (const path of paths) {
    let source;
    try {
      source = staged ? git(['show', `:${path}`]) : readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    if (!/findOneAndUpdate|findByIdAndUpdate|findOneAndReplace/.test(source)) continue;
    for (const line of findNewOptionLines(source)) violations.push(`${path}:${line}`);
  }

  if (violations.length > 0) {
    console.log(violations.join('\n'));
    console.log("The Mongoose `new` option is deprecated; use returnDocument: 'after' (or 'before').");
    process.exit(1);
  }
  console.log('No deprecated Mongoose new option in non-test source.');
}

const invoked = process.argv[1];
if (invoked && realpathSync(invoked) === fileURLToPath(import.meta.url)) main();
