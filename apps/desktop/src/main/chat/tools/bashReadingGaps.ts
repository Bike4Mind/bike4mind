import type { Node } from 'web-tree-sitter';

/** Whether a here-doc's delimiter is quoted (`<<'EOF'`, `<<"EOF"`, `<<\EOF`), so bash expands nothing in its body. */
function quotedHeredoc(body: Node): boolean {
  const start = body.parent?.namedChildren.find(child => child?.type === 'heredoc_start');
  return start !== undefined && start !== null && /['"\\]/.test(start.text);
}

/** Whether the character at `index` is escaped by an odd run of backslashes before it. */
function escaped(source: string, index: number): boolean {
  let run = 0;
  for (let at = index - 1; at >= 0 && source[at] === '\\'; at--) run++;
  return run % 2 === 1;
}

/** Whether an unquoted here-doc body holds a backtick substitution, which bash runs. */
function heredocRunsBacktick(body: Node, source: string): boolean {
  if (quotedHeredoc(body)) return false;
  for (let at = body.startIndex; at < body.endIndex; at++) {
    if (source[at] === '`' && !escaped(source, at)) return true;
  }
  return false;
}

/**
 * Whether the parse of `source` leaves out a command bash runs: a backtick substitution in an unquoted here-doc
 * body, which the parser keeps as text. The scan then treats the command as unreadable.
 */
export function readsUnlikeBash(root: Node): boolean {
  return root.descendantsOfType('heredoc_body').some(body => body !== null && heredocRunsBacktick(body, root.text));
}
