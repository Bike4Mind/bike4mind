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

/** Text in a double-quoted substitution's here-doc body that bash 3.2 reads as an escape or an expansion. */
const SHELL_SYNTAX_IN_BODY = /\\|\$[({[]/;

/** Backtick-pair content the balance scan models: plain text, with no quote, escape, expansion or paren. */
const PLAIN_BACKTICK_TEXT = /^[^\\'"`$()\n]*$/;

/** Double-quoted content the balance scan models: plain text, with no escape, expansion, backtick or paren. */
const PLAIN_DOUBLE_QUOTED_TEXT = /^[^\\\\$`()\n]*$/;

/** The node types a here-doc in a substitution may sit under: the commit-message, assignment and pipeline shapes. */
const READABLE_ANCESTORS = new Set([
  'command_substitution',
  'process_substitution',
  'string',
  'concatenation',
  'command',
  'variable_assignment',
  'declaration_command',
  'pipeline',
  'list',
  'redirected_statement',
  'program',
]);

const PLAIN_DELIMITER = /^[A-Za-z0-9_]+$/;

/**
 * Whether a here-doc body closes everything it opens, as bash 3.2 matches it inside `$( )`: single-quoted, plain-text
 * double-quoted and plain-text backtick spans end inside the body, and parentheses balance without ever closing early. Anything not
 * modelled here counts as not balanced: `$'`, `$"`, an escape outside quotes, a `#` that may start a comment, a
 * double quote (read as unbalanced rather than modelled), and any expansion. Only then do quotes and backticks in the
 * body leave the end of the substitution where the parse puts it.
 */
function bodyBalances(body: string): boolean {
  let depth = 0;
  for (let at = 0; at < body.length; at++) {
    const char = body[at];
    if (char === '$' && /['"({[]/.test(body[at + 1] ?? '')) return false;
    if (char === '\\') return false;
    if (char === '#' && (at === 0 || /[\s;&|()]/.test(body[at - 1]))) return false;
    if (char === '"') {
      const close = body.indexOf('"', at + 1);
      if (close === -1 || !PLAIN_DOUBLE_QUOTED_TEXT.test(body.slice(at + 1, close))) return false;
      at = close;
    } else if (char === "'") {
      const close = body.indexOf("'", at + 1);
      if (close === -1) return false;
      at = close;
    } else if (char === '`') {
      const close = body.indexOf('`', at + 1);
      if (close === -1 || !PLAIN_BACKTICK_TEXT.test(body.slice(at + 1, close))) return false;
      at = close;
    } else if (char === '(') {
      depth++;
    } else if (char === ')' && --depth < 0) {
      return false;
    }
  }
  return depth === 0;
}

/** Whether `node` is a command or process substitution, whose end bash 3.2 finds by matching characters. */
function isSubstitution(node: Node): boolean {
  return node.type === 'command_substitution' || node.type === 'process_substitution';
}

/**
 * Whether a here-doc inside a command or process substitution may be read by bash 3.2 differently from the parse.
 * Bash 3.2 finds the end of `$( )`, `<( )` and `>( )` by matching quotes and parentheses, and of a backtick
 * substitution by the next backtick, without regard to the here-doc. So such a here-doc is readable only when its
 * delimiter is a plain word, the substitution's own text outside the body holds no `)` before its closing one (as an
 * arm of a `case` would), and its body is no more than plain text. The exception is a `$( )` directly inside a
 * double-quoted string, such as a commit message in `"$(cat <<'EOF' ... )"`: there a body with a `)` and no quote
 * or escape is read the same way, as is a body whose quotes and backticks balance (see bodyBalances). Every
 * enclosing substitution is checked, since an inner one is matched as part of the outer one. The body runs from the
 * line after the delimiter's to the closing line.
 */
function heredocEndsSubstitutionEarly(redirect: Node, source: string): boolean {
  const substitutions: Node[] = [];
  for (let ancestor = redirect.parent; ancestor; ancestor = ancestor.parent) {
    if (isSubstitution(ancestor)) substitutions.push(ancestor);
  }
  if (substitutions.length === 0) return false;
  // Bash 3.2 matches `${ }`, `$[ ]` and subscripts by their own closers, so only the listed shapes are read.
  for (let ancestor = redirect.parent; ancestor; ancestor = ancestor.parent) {
    if (!READABLE_ANCESTORS.has(ancestor.type)) return true;
  }

  const start = redirect.namedChildren.find(child => child?.type === 'heredoc_start');
  if (!start) return true;
  const delimiter = sourceDelimiter(source, start.startIndex);
  if (!delimiter || !PLAIN_DELIMITER.test(delimiter.text)) return true;
  const lineEnd = source.indexOf('\n', start.endIndex);
  if (lineEnd === -1) return false;
  const close = redirect.namedChildren.find(child => child?.type === 'heredoc_end');
  const bodyEnd = close ? close.startIndex : redirect.endIndex;
  const body = source.slice(lineEnd + 1, bodyEnd);
  const quoted = /['"`]/.test(body);
  const closer = body.includes(')');

  return substitutions.some(substitution => {
    if (substitution.endIndex <= lineEnd) return true;
    const doubleQuoted = !backtickSubstitution(substitution) && directlyDoubleQuoted(substitution);
    if (quoted && !(doubleQuoted && bodyBalances(body))) return true;
    if (closer && (!doubleQuoted || SHELL_SYNTAX_IN_BODY.test(body))) return true;
    if (backtickSubstitution(substitution)) return false;
    const outside = source.slice(substitution.startIndex, lineEnd + 1) + source.slice(bodyEnd, substitution.endIndex);
    return outside.split(')').length > 2;
  });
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

/** Node types whose text bash does not read as command words, so a line-start continuation in them joins no commands. */
const TEXT_ONLY = new Set(['raw_string', 'string', 'heredoc_body', 'comment', 'ansi_c_string']);

/**
 * Whether a backslash begins a line (the script's first or after a newline), or is followed by a CR anywhere, outside
 * quoted text and a here-doc body. At a line start bash removes a backslash-newline and runs the next line as its own
 * command (`:\n\\\nk1` runs `k1`), or reads `\k1` as the command `k1`, while the parse keeps one command. Before a CR
 * bash escapes the CR and the LF ends the command, while the parse joins the lines. Inside `$( )` it still counts.
 */
function continuationStartsLine(root: Node, source: string): boolean {
  // Read from the source, as heredocBodyMisread does: the parse can hand a body line that starts with a backslash
  // to the command as a word. An unquoted body's continuations are judged there.
  const bodies = root.descendantsOfType('heredoc_redirect').flatMap(redirect => {
    const start = redirect?.namedChildren.find(child => child?.type === 'heredoc_start');
    if (!redirect || !start) return [];
    const close = redirect.namedChildren.find(child => child?.type === 'heredoc_end');
    return [{ from: source.indexOf('\n', start.endIndex), to: close ? close.startIndex : redirect.endIndex }];
  });
  for (let at = source.indexOf('\\'); at !== -1; at = source.indexOf('\\', at + 1)) {
    // A backslash that starts a line, or that precedes a CR anywhere: the parse joins or splits these unlike bash.
    if (!(at === 0 || source[at - 1] === '\n' || source[at + 1] === '\r')) continue;
    if (bodies.some(body => body.from < at && at < body.to)) continue;
    let node: Node | null = root.descendantForIndex(at);
    while (node && !TEXT_ONLY.has(node.type) && node.type !== 'command_substitution') node = node.parent;
    if (!node || node.type === 'command_substitution') return true;
  }
  return false;
}

/**
 * Whether the position `at` is not part of `limit`'s own words: quoted text, a comment, a here-doc body, or a
 * substitution, whose commands are checked on their own.
 */
function outsideOwnWords(root: Node, at: number, limit: Node): boolean {
  for (let node: Node | null = root.descendantForIndex(at); node && node.id !== limit.id; node = node.parent) {
    if (TEXT_ONLY.has(node.type) || isSubstitution(node)) return true;
  }
  return false;
}

/**
 * Whether a command has a line continuation from its start to the end of its program word, an assignment or redirect
 * before it included (`x=1 \<newline>git push`, `g\<newline>it push`). Bash removes the backslash-newline before it
 * splits words, so which word runs as the program is not taken from the parse. The parse can end the program word just
 * before a glued backslash, so one there counts too.
 */
function continuedProgram(root: Node, source: string): boolean {
  return root.descendantsOfType('command').some(command => {
    const name = command?.childForFieldName('name');
    if (!command || !name) return false;
    for (
      let at = source.indexOf('\\', command.startIndex);
      at !== -1 && at <= name.endIndex;
      at = source.indexOf('\\', at + 1)
    ) {
      if (escaped(source, at) || !endsLine(source, at)) continue;
      if (!outsideOwnWords(root, at, command)) return true;
    }
    return false;
  });
}

const ESCAPED_BLANK_NEWLINE = /\\[ \t\f\v]\r?\n/g;

/**
 * Whether an assignment, as parsed, runs past a newline that follows a backslash and a blank (`x=\<space><newline>k1`).
 * Bash reads the backslash as escaping the blank, so the newline ends the assignment and the next line runs as its own
 * command, while the parse keeps both lines in the value.
 */
function assignmentSpansEscapedBlank(root: Node, source: string): boolean {
  for (const match of source.matchAll(ESCAPED_BLANK_NEWLINE)) {
    const at = match.index;
    if (escaped(source, at)) continue;
    const newline = at + match[0].length - 1;
    let node: Node | null = root.descendantForIndex(at);
    while (node && !TEXT_ONLY.has(node.type) && node.type !== 'variable_assignment') node = node.parent;
    if (node?.type === 'variable_assignment' && node.endIndex > newline) return true;
  }
  return false;
}

/**
 * Whether the parse of `source` (the whole command, from which `root`'s positions count) may differ from what bash
 * runs: a here-doc the parse closes elsewhere than bash does, a line that begins with a line continuation (see
 * continuationStartsLine), a continuation in a prefixed program word (see continuedProgram), an assignment that runs
 * past an escaped blank and a newline (see assignmentSpansEscapedBlank), or, in an unquoted here-doc body, a backtick
 * substitution, an arithmetic expansion, a line continuation or a `$(` the parse does not read (see
 * heredocBodyMisread). The scan then treats the command as unreadable.
 */
export function readsUnlikeBash(root: Node, source: string): boolean {
  if (
    closesUnlikeBash(root, source) ||
    continuationStartsLine(root, source) ||
    continuedProgram(root, source) ||
    assignmentSpansEscapedBlank(root, source)
  ) {
    return true;
  }
  return root
    .descendantsOfType('heredoc_redirect')
    .some(
      redirect =>
        redirect !== null && (heredocBodyMisread(redirect, source) || heredocEndsSubstitutionEarly(redirect, source))
    );
}
