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

/** Whether `node` is a backtick command substitution rather than `$( )`. */
function backtickSubstitution(node: Node): boolean {
  return node.text.startsWith('`');
}

/** Whether a command substitution sits directly inside a double-quoted string, as in `"$(cat <<'EOF' ... )"`. */
function directlyDoubleQuoted(substitution: Node): boolean {
  return substitution.parent?.type === 'string';
}

/** Text in a double-quoted substitution's here-doc body that bash 3.2 reads as quoting, escaping or an expansion. */
const SHELL_SYNTAX_IN_BODY = /["'`\\]|\$[({[]/;

/**
 * Whether a here-doc inside a command substitution has a body bash 3.2 reads differently from the parse. Bash 3.2
 * finds the end of `$( )` by matching parentheses, and of a backtick substitution by the next backtick, without
 * regard to the here-doc, so a body holding `)` (or a backtick) is unreadable. The exception is a `$( )` directly
 * inside a double-quoted string, such as a commit message in `"$(cat <<'EOF' ... )"`, whose body is plain text: the
 * rest of the string is then literal in both readings. Every enclosing substitution is checked, since an inner one
 * is matched as part of the outer one. The body runs from the line after the delimiter's to the closing line.
 */
function heredocEndsSubstitutionEarly(redirect: Node, source: string): boolean {
  const start = redirect.namedChildren.find(child => child?.type === 'heredoc_start');
  if (!start) return true;
  const lineEnd = source.indexOf('\n', start.endIndex);
  if (lineEnd === -1) return false;
  const close = redirect.namedChildren.find(child => child?.type === 'heredoc_end');
  const body = source.slice(lineEnd + 1, close ? close.startIndex : redirect.endIndex);
  for (let ancestor = redirect.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type !== 'command_substitution') continue;
    if (backtickSubstitution(ancestor)) {
      if (body.includes('`')) return true;
    } else if (body.includes(')')) {
      if (!directlyDoubleQuoted(ancestor) || SHELL_SYNTAX_IN_BODY.test(body)) return true;
    }
  }
  return false;
}

/** A here-doc delimiter as bash reads it from the source: the word after `<<`, with quotes removed. */
type SourceDelimiter = { text: string; end: number };

const WORD_END = new Set([' ', '\t', '\n', ';', '|', '&', '(', ')', '<', '>']);

/**
 * The delimiter word at `from`, with quote removal as bash does it, or null for a form read here as unreadable
 * (ANSI-C or locale quoting, an unterminated quote). The word ends at the first unquoted blank or metacharacter.
 */
function sourceDelimiter(source: string, from: number): SourceDelimiter | null {
  let text = '';
  let at = from;
  while (at < source.length && !WORD_END.has(source[at])) {
    const char = source[at];
    if (char === '$' && (source[at + 1] === "'" || source[at + 1] === '"')) return null;
    if (char === '\\') {
      if (at + 1 >= source.length) return null;
      text += source[at + 1];
      at += 2;
    } else if (char === "'") {
      const close = source.indexOf("'", at + 1);
      if (close === -1) return null;
      text += source.slice(at + 1, close);
      at = close + 1;
    } else if (char === '"') {
      at++;
      while (at < source.length && source[at] !== '"') {
        if (source[at] === '\\' && '$`"\\'.includes(source[at + 1] ?? '')) at++;
        text += source[at];
        at++;
      }
      if (source[at] !== '"') return null;
      at++;
    } else {
      text += char;
      at++;
    }
  }
  return { text, end: at };
}

/**
 * Whether the parser's closing line for a here-doc is not the one bash closes at: bash ends the body at the first
 * source line equal to the delimiter (leading tabs removed for `<<-`), which the parser can place differently, so
 * commands after bash's closing line would be read as body text. A delimiter the parse reads differently from the
 * source, a missing closing line, or a parsed close elsewhere all count. `bodyStart` is where the body's first line
 * begins.
 */
function closeDiffers(redirect: Node, source: string, bodyStart: number): { differs: boolean; bashEnd: number } {
  const start = redirect.namedChildren.find(child => child?.type === 'heredoc_start');
  if (!start) return { differs: true, bashEnd: bodyStart };
  const stripsTabs = /<<-\s*$/.test(source.slice(0, start.startIndex));
  const delimiter = sourceDelimiter(source, start.startIndex);
  if (!delimiter || delimiter.end !== start.endIndex) return { differs: true, bashEnd: bodyStart };
  for (let lineStart = bodyStart; lineStart <= source.length;) {
    const newline = source.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? source.length : newline;
    const line = source.slice(lineStart, lineEnd);
    if ((stripsTabs ? line.replace(/^\t+/, '') : line) === delimiter.text) {
      const close = redirect.namedChildren.find(child => child?.type === 'heredoc_end');
      const indent = stripsTabs ? (/^\t*/.exec(line)?.[0].length ?? 0) : 0;
      const same = !!close && close.endIndex === lineEnd && close.startIndex === lineStart + indent;
      return { differs: !same, bashEnd: lineEnd };
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return { differs: true, bashEnd: source.length };
}

/** Whether any here-doc closes, as the parse reads it, somewhere other than where bash closes it. */
function closesUnlikeBash(root: Node, source: string): boolean {
  const redirects = root
    .descendantsOfType('heredoc_redirect')
    .filter((redirect): redirect is Node => redirect !== null)
    .sort((a, b) => a.startIndex - b.startIndex);
  const nextBodyStart = new Map<number, number>();
  for (const redirect of redirects) {
    const start = redirect.namedChildren.find(child => child?.type === 'heredoc_start');
    if (!start) return true;
    const lineEnd = source.indexOf('\n', start.endIndex);
    if (lineEnd === -1) return true;
    const bodyStart = nextBodyStart.get(lineEnd) ?? lineEnd + 1;
    const { differs, bashEnd } = closeDiffers(redirect, source, bodyStart);
    if (differs) return true;
    nextBodyStart.set(lineEnd, bashEnd + 1);
  }
  return false;
}

/**
 * Whether the parse of `source` (the whole command, from which `root`'s positions count) may differ from what bash
 * runs: a here-doc the parse closes elsewhere than bash does, or, in an unquoted here-doc body, a backtick
 * substitution, an arithmetic expansion, a line continuation or a `$(` the parse does not read (see
 * heredocBodyMisread). The scan then treats the command as unreadable.
 */
export function readsUnlikeBash(root: Node, source: string): boolean {
  if (closesUnlikeBash(root, source)) return true;
  return root
    .descendantsOfType('heredoc_redirect')
    .some(
      redirect =>
        redirect !== null && (heredocBodyMisread(redirect, source) || heredocEndsSubstitutionEarly(redirect, source))
    );
}
