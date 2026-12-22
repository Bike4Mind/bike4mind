import type { ApprovalPart } from '../tools/types';
import { commandWords, gitSubcommandIndex } from './commandWords';

/** Shell keywords and grouping words that can open a part without being its program (`then npm publish`). */
const LEADING_KEYWORDS = /^(?:(?:then|do|else|elif|if|while|until|!|\{)(?:\s+|$))+/;

/**
 * A text-level split of a shell command the scan could not read (parse failure, deadline, or longer
 * than the scan accepts), so the floor and the user's ask rules can still see each part. It knows
 * nothing of quoting: a quoted `;` splits too, and a part may carry a stray quote, so callers also
 * try the quote-stripped form. A false part can only make a call ask, never run or be refused:
 * rules.ts turns a deny rule that names only a text part into an ask.
 */
/** What separates one command of a script from the next, as unreadShellParts reads it. */
export const SHELL_SEPARATORS = /&&|\|\||\$\(|[;&|\n`()]/;

export function unreadShellParts(script: string): string[] {
  return script
    .replace(/\\\r?\n/g, ' ')
    .split(SHELL_SEPARATORS)
    .map(part => part.trim().replace(LEADING_KEYWORDS, ''))
    .filter(part => part.length > 0);
}

/** `part` as the shell would read it once its quotes and backslashes are removed. */
export const withoutQuotes = (part: string): string => part.replace(/["'\\]/g, '');

/**
 * `part` split into the words the shell passes on: quotes and backslashes removed, but a quoted word kept
 * whole, so `git -C "my repo" push` reads `my repo` as -C's value rather than `repo` as git's subcommand.
 * An unclosed quote runs to the end of the part.
 */
export function shellWords(part: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < part.length; index += 1) {
    const char = part[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
    } else if (char === '\\') {
      index += 1;
      word += part[index] ?? '';
      inWord = true;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/**
 * A part as the readable path names it to a rule: leading assignments and wrappers (`env X=1`, `nice`,
 * `command`) dropped, and git's global options (`git -C . push`) stepped past to the subcommand.
 */
export function normalizedPart(part: string): string {
  const { invoked } = commandWords(shellWords(part));
  const subcommand = gitSubcommandIndex(invoked);
  const words = subcommand > 1 ? ['git', ...invoked.slice(subcommand)] : invoked;
  return words.join(' ');
}

const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

/** The script an `eval` or a shell's `-c` runs, as text, or null when `words` is neither. */
export function nestedScript(words: readonly string[]): string | null {
  if (words[0] === 'eval') return words.slice(1).join(' ');
  if (!SHELLS.has(words[0] ?? '')) return null;
  const option = words.findIndex((word, index) => index > 0 && /^-[a-z]*c[a-z]*$/.test(word));
  return option > 0 ? words.slice(option + 1).join(' ') : null;
}

/**
 * What a rule sees of an unreadable script beside the whole of it: each text part as written and as the
 * readable path would name it (see normalizedPart). None is coverable, so no allow rule covers the script.
 */
export function unreadPartEntries(script: string): ApprovalPart[] {
  const seen = new Set<string>([script]);
  const entries: ApprovalPart[] = [];
  for (const part of unreadShellParts(script)) {
    for (const [text, words] of [
      [part, withoutQuotes(part)],
      [normalizedPart(part), normalizedPart(part)],
    ]) {
      if (text.length === 0 || seen.has(text)) continue;
      seen.add(text);
      entries.push({ text, pattern: text, coverable: false, words, fromText: true });
    }
  }
  return entries;
}
