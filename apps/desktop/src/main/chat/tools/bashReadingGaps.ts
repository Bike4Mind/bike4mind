import type { Node } from 'web-tree-sitter';

/** Whether a here-doc's delimiter is quoted (`<<'EOF'`, `<<"EOF"`, `<<\EOF`), so bash expands nothing in its body. */
function quotedDelimiter(start: Node): boolean {
  return /['"\\]/.test(start.text);
}

/** Whether the character at `index` is escaped by an odd run of backslashes before it. */
function escaped(source: string, index: number): boolean {
  let run = 0;
  for (let at = index - 1; at >= 0 && source[at] === '\\'; at--) run++;
  return run % 2 === 1;
}

/** Characters that a line continuation beside them may join into a substitution or expansion. */
const JOINS_EXPANSION = new Set(['$', '(', '{', '`']);

/** Whether the unescaped backslash at `at` ends its line, and a character beside it could join into an expansion. */
function continuationJoins(source: string, at: number): boolean {
  const newline = source.startsWith('\r\n', at + 1) ? at + 2 : at + 1;
  if (source[newline] !== '\n') return false;
  return JOINS_EXPANSION.has(source[at - 1] ?? '') || JOINS_EXPANSION.has(source[newline + 1] ?? '');
}

/**
 * Whether an unquoted here-doc's body holds what bash runs or expands but the parse misreads: a backtick
 * substitution, kept as text; an arithmetic expansion `$((`, read as a command; or a line continuation beside `$`,
 * `(`, `{` or a backtick, which bash removes first and so may join into a substitution (`$\<newline>(cmd)`). The body is the text from the
 * line after the delimiter's to the closing line, read from the source: the parser can misplace a body line that
 * starts with a backslash, so its `heredoc_body` node is not relied on.
 */
function heredocBodyMisread(redirect: Node, source: string): boolean {
  const start = redirect.namedChildren.find(child => child?.type === 'heredoc_start');
  if (!start || quotedDelimiter(start)) return false;
  const close = redirect.namedChildren.find(child => child?.type === 'heredoc_end');
  const lineEnd = source.indexOf('\n', start.endIndex);
  if (lineEnd === -1) return false;
  const end = close ? close.startIndex : redirect.endIndex;
  for (let at = lineEnd + 1; at < end; at++) {
    if (escaped(source, at)) continue;
    if (source[at] === '`' || source.startsWith('$((', at)) return true;
    if (source[at] === '\\' && continuationJoins(source, at)) return true;
  }
  return false;
}

/**
 * Whether the parse of `source` (the whole command, from which `root`'s positions count) may differ from what bash
 * runs in an unquoted here-doc body: a backtick substitution or an arithmetic expansion there (see
 * heredocBodyMisread). The scan then treats the command as unreadable.
 */
export function readsUnlikeBash(root: Node, source: string): boolean {
  return root
    .descendantsOfType('heredoc_redirect')
    .some(redirect => redirect !== null && heredocBodyMisread(redirect, source));
}
