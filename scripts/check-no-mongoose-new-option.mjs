#!/usr/bin/env node
// Fails when non-test source passes the deprecated Mongoose `new: true|false` option in the options
// argument (third argument) of findOneAndUpdate / findByIdAndUpdate / findOneAndReplace. Mongoose 9
// warns on it at error level; use `returnDocument: 'after' | 'before'`.
//
// Only a literal `new:` key at the top level of that options object is flagged, so unrelated objects
// with a `new` key (UI state maps, `$set: { new: true }` update payloads) pass. An options object
// held in a variable is not followed. Source is parsed with the TypeScript AST, so comments and
// string contents are ignored.
//
// Runs from repo-guards.sh (CI, `pnpm verify`, pre-push) and the husky pre-commit, which passes
// --staged to check the index instead of the working tree.
//
// Usage: check-no-mongoose-new-option.mjs [--staged]

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const CALLEES = new Set(['findOneAndUpdate', 'findByIdAndUpdate', 'findOneAndReplace']);

function scriptKindFor(fileName) {
  if (/\.tsx$/i.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/i.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function calleeName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function isNewKey(name) {
  return (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'new';
}

/** 1-based line numbers of every deprecated `new` option found in `rawSource`. */
export function findNewOptionLines(rawSource, fileName = 'file.ts') {
  const sourceFile = ts.createSourceFile(fileName, rawSource, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  const lines = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && CALLEES.has(calleeName(node.expression))) {
      const options = node.arguments[2];
      if (options && ts.isObjectLiteralExpression(options)) {
        for (const prop of options.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            isNewKey(prop.name) &&
            (prop.initializer.kind === ts.SyntaxKind.TrueKeyword || prop.initializer.kind === ts.SyntaxKind.FalseKeyword)
          ) {
            lines.push(sourceFile.getLineAndCharacterOfPosition(prop.getStart(sourceFile)).line + 1);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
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
    for (const line of findNewOptionLines(source, path)) violations.push(`${path}:${line}`);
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
