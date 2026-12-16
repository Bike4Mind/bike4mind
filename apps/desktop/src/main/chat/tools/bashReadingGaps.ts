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

/**
 * Whether the backslash at `at` ends its line, making a line continuation. bash keeps a backslash before CR LF as
 * text, so a CRLF split joins nothing; it is flagged anyway, to be safe.
 */
function endsLine(source: string, at: number): boolean {
  return source[at + 1] === '\n' || source.startsWith('\r\n', at + 1);
}

/** Whether the character at `index` lies inside one of the parsed command substitutions. */
function coveredBy(substitutions: readonly (Node | null)[], index: number): boolean {
  return substitutions.some(node => node !== null && node.startIndex <= index && index < node.endIndex);
}

/**
 * Whether an unquoted here-doc's body holds what bash runs or expands but the parse misreads: a backtick
 * substitution, kept as text; an arithmetic expansion `$((`, read as a command; or a line continuation, which bash
 * removes first and so may join words, a substitution (`$\<newline>(cmd)`) or the closing delimiter; or a `$(` that
 * no parsed command substitution covers, as when the line is tab-indented or the here-doc is `<<-`. The body is
 * the text from the line after the delimiter's to the closing line, read from the source: the parser can misplace a
 * body line that starts with a backslash, so its `heredoc_body` node is not relied on.
 */
function heredocBodyMisread(redirect: Node, source: string): boolean {
  const start = redirect.namedChildren.find(child => child?.type === 'heredoc_start');
  if (!start || quotedDelimiter(start)) return false;
  const close = redirect.namedChildren.find(child => child?.type === 'heredoc_end');
  const lineEnd = source.indexOf('\n', start.endIndex);
  if (lineEnd === -1) return false;
  const parsedSubstitutions = redirect.descendantsOfType('command_substitution');
  const end = close ? close.startIndex : redirect.endIndex;
  for (let at = lineEnd + 1; at < end; at++) {
    if (escaped(source, at)) continue;
    if (source[at] === '`' || source.startsWith('$((', at)) return true;
    if (source.startsWith('$(', at) && !coveredBy(parsedSubstitutions, at)) return true;
    if (source[at] === '\\' && endsLine(source, at)) return true;
  }
  return false;
}

/**
 * Whether the parse of `source` (the whole command, from which `root`'s positions count) may differ from what bash
 * runs in an unquoted here-doc body: a backtick substitution, an arithmetic expansion, a line continuation, or a `$(`
 * that no parsed substitution covers (see heredocBodyMisread). The scan then treats the command as unreadable.
 */
export function readsUnlikeBash(root: Node, source: string): boolean {
  return root
    .descendantsOfType('heredoc_redirect')
    .some(redirect => redirect !== null && heredocBodyMisread(redirect, source));
}
