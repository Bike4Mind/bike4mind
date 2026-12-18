import { readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * Text-level readers for infra/ declarations. infra/ is an SST program and does not load outside
 * `sst`, so guards over it match the literals it evaluates. The scanner is pinned in
 * contentHashCoverage.test.ts.
 */

/**
 * Drops comments while leaving string and regex literals intact, in one pass so an apostrophe in
 * prose ("it is") reads as comment text rather than opening a string, and a quote inside a regex
 * (infra/routerFunctionCode.ts) does not flip string parity. A `/` opens a regex only after an
 * operator, an opening bracket or a keyword, never after an operand or a postfix `++`/`--`, which
 * is how it tells one from division. `keepLines` keeps a block comment's newlines so line numbers
 * still match the original source. Comment and URL cases are pinned in contentHashCoverage.test.ts,
 * regex, division and `keepLines` cases in wildcardIamAction.test.ts.
 */
export function stripComments(source: string, { keepLines = false } = {}): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (two === '/*') {
      const end = source.indexOf('*/', i + 2);
      const next = end === -1 ? source.length : end + 2;
      if (keepLines) out += source.slice(i, next).replace(/[^\n]/g, '');
      i = next;
      continue;
    }
    if (source[i] === '/' && regexMayStart(out)) {
      const end = regexEnd(source, i);
      if (end !== -1) {
        out += source.slice(i, end);
        i = end;
        continue;
      }
    }
    const quote = source[i];
    if (quote === '"' || quote === "'" || quote === '`') {
      out += source[i++];
      while (i < source.length) {
        if (source[i] === '\\') {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i];
        if (source[i++] === quote) break;
      }
      continue;
    }
    out += source[i++];
  }
  return out;
}

const REGEX_AFTER_KEYWORD = /(?:^|[^\w$])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/;

function regexMayStart(before: string): boolean {
  const prior = before.slice(-256).trimEnd();
  if (/(?:\+\+|--)$/.test(prior)) return false;
  return prior === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(prior) || REGEX_AFTER_KEYWORD.test(prior);
}

/** Index just past the regex literal opening at `start` (flags included), or -1 if none closes on its line. */
function regexEnd(source: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const c = source[i];
    if (c === '\n') return -1;
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let j = i + 1;
      while (/[a-z]/i.test(source[j] ?? '')) j++;
      return j;
    }
  }
  return -1;
}

/**
 * The sole match for `anchor`, asserted unique rather than merely present.
 *
 * `indexOf` returning -1 degrades to "search from the start", which is how a guard like this one
 * goes quietly green after the declaration it reads is renamed - the same silent-drift failure it
 * exists to prevent, one level up. Two matches are equally loud, so a second copyFiles list in
 * a scanned declaration has to be read rather than skipped. Each anchor is matched against the
 * declaration slice, not the whole file, so an unrelated Lambda gaining copyFiles stays quiet.
 */
export function soleMatch(source: string, anchor: RegExp, what: string): RegExpExecArray {
  const matches = [...source.matchAll(anchor)];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one ${what}, found ${matches.length}. Point this guard at the new shape.`);
  }
  return matches[0] as RegExpExecArray;
}

/**
 * Slice from the first `open` at or after `startIndex` through its matching close. Runs on
 * comment-stripped source and does not skip string literals, so a bracket inside one miscounts.
 */
export function balanced(source: string, startIndex: number, open: string, close: string): string {
  const start = source.indexOf(open, startIndex);
  if (start === -1) throw new Error(`No ${open} after index ${startIndex}`);
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if (source[i] === open) depth++;
    else if (source[i] === close && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unbalanced ${open} starting at index ${start}`);
}

const quoted = () => /(['"`])([^'"`]*)\1/g;

/**
 * String literals of an array literal, with the leftovers checked. A spread or an identifier in
 * the list would otherwise just be absent from the extracted set, which reads here as "nothing
 * drifted" - a silent pass, the failure this guard exists to make loud.
 */
export function arrayLiterals(arrayLiteral: string, what: string): string[] {
  const residue = arrayLiteral.replace(quoted(), '').trim();
  if (!/^\[[\s,]*\]$/.test(residue)) {
    throw new Error(`${what} holds something other than string literals: ${residue}`);
  }
  return [...arrayLiteral.matchAll(quoted())].map(match => match[2]);
}

/**
 * `from:` sources of a copyFiles array. Counted against the number of `from:` keys so an entry
 * this cannot parse - a double-quoted path, a template literal, a variable - fails loudly rather
 * than going missing from the comparison, where its absence would read as agreement.
 */
export function copiedFrom(copyFilesList: string): string[] {
  const keys = copyFilesList.match(/\bfrom:/g)?.length ?? 0;
  const values = [...copyFilesList.matchAll(/\bfrom:\s*(['"`])([^'"`]*)\1/g)].map(match => match[2]);
  if (values.length !== keys) {
    throw new Error(`copyFiles has ${keys} \`from:\` keys but ${values.length} parse as string literals.`);
  }
  return values;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const isInfraCorpusFile = (rel: string) =>
  /\.[cm]?[jt]s$/.test(rel) && !rel.split(path.sep).includes('__tests__');

/** sst.config.ts plus every infra/ source file outside __tests__, repo-relative and sorted. */
export function infraCorpusFiles(): string[] {
  const infra = readdirSync(path.join(REPO_ROOT, 'infra'), { recursive: true, encoding: 'utf8' })
    .filter(isInfraCorpusFile)
    .map(rel => path.join('infra', rel));
  return ['sst.config.ts', ...infra].sort();
}
