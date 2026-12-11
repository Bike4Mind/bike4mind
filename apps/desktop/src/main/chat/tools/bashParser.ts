import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Language, Parser, type Node, type Tree } from 'web-tree-sitter';

/**
 * Where a wasm asset lives. The build copies both into `wasm/` beside the main bundle; from a
 * source checkout (dev server, vitest) that directory does not exist, so the packages they come
 * from are resolved instead.
 */
function wasmPath(file: string, fallback: string): string {
  const bundled = join(__dirname, 'wasm', file);
  if (existsSync(bundled)) return bundled;
  return createRequire(join(__dirname, 'noop.js')).resolve(fallback);
}

let parser: Promise<Parser> | undefined;

async function createParser(): Promise<Parser> {
  const runtime = wasmPath('tree-sitter.wasm', 'web-tree-sitter/tree-sitter.wasm');
  await Parser.init({ locateFile: () => runtime });
  const bash = await Language.load(
    new Uint8Array(await readFile(wasmPath('tree-sitter-bash.wasm', 'tree-sitter-bash/tree-sitter-bash.wasm')))
  );
  const created = new Parser();
  created.setLanguage(bash);
  return created;
}

/** Statements a redirect can follow and still take words after it: bash reads those words as the command's arguments. */
const SIMPLE_STATEMENTS = new Set(['command', 'declaration_command', 'unset_command']);

const named = (node: Node): Node[] =>
  node.namedChildren.filter((child): child is Node => child !== null && child.type !== 'comment');

/** The simple command a redirect on `body` feeds: the last of an `&&`/`||` list or pipeline, past a `!`. */
function receivingStatement(body: Node): Node | null {
  let at: Node | undefined = body;
  while (at && (at.type === 'list' || at.type === 'pipeline' || at.type === 'negated_command')) at = named(at).at(-1);
  return at && SIMPLE_STATEMENTS.has(at.type) ? at : null;
}

/** Redirect operators that close a descriptor (`3>&-`, `<&-`): the `-` is part of the operator, so they take no target word. */
const CLOSING_REDIRECT_OPERATORS = new Set(['>&-', '<&-']);

const REDIRECTS = ['file_redirect', 'heredoc_redirect'];

/** A descriptor bash reads as one: digits, or a `{name}` it assigns. Anything else the parser files as one is an argument. */
const DESCRIPTOR = /^(?:\d+|\{[A-Za-z_]\w*\})$/;

function operatorOf(redirect: Node): string {
  return redirect.children.find(child => child !== null && !child.isNamed)?.type ?? '';
}

/** How many words a file redirect takes as its target: none for the closing forms, one otherwise. */
function targetWordCount(redirect: Node): number {
  return CLOSING_REDIRECT_OPERATORS.has(operatorOf(redirect)) ? 0 : 1;
}

/**
 * The words a redirect holds after its target (`> f --force`, `3>&- --force`, `<<EOF -n`), which bash runs as
 * arguments of the command the redirect feeds. The parser files them as further destinations, or heredoc arguments.
 */
export function wordsAfterRedirectTarget(redirect: Node): Node[] {
  const words =
    redirect.type === 'file_redirect'
      ? redirect.childrenForFieldName('destination').slice(targetWordCount(redirect))
      : redirect.type === 'heredoc_redirect'
        ? redirect.childrenForFieldName('argument')
        : [];
  return words.filter((word): word is Node => word !== null);
}

/**
 * Whether the parser's reading of a redirect may differ from the arguments bash runs: it holds words after its
 * target, or a descriptor that is not one to bash (`-9> f`, where bash passes `-9` as an argument).
 */
export function redirectHasUnplacedWords(redirect: Node): boolean {
  const descriptor = redirect.childForFieldName('descriptor');
  return wordsAfterRedirectTarget(redirect).length > 0 || (descriptor !== null && !DESCRIPTOR.test(descriptor.text));
}

/** A statement's own redirects, including one nested in a heredoc redirect (`<<EOF > f`), in source order. */
function statementRedirects(statement: Node, body: Node | null): Node[] {
  return named(statement)
    .filter(child => child.id !== body?.id)
    .flatMap(child => child.descendantsOfType(REDIRECTS))
    .filter((node): node is Node => node !== null);
}

/** A redirect as bash applies it, without the words after its target. */
function redirectShape(redirect: Node): string {
  const target =
    redirect.type === 'file_redirect'
      ? redirect
          .childrenForFieldName('destination')
          .slice(0, targetWordCount(redirect))
          .map(word => word?.text ?? '')
      : named(redirect)
          .filter(child => child.type === 'heredoc_start')
          .map(child => child.text);
  return [redirect.type, redirect.childForFieldName('descriptor')?.text ?? '', operatorOf(redirect), ...target].join(
    ' '
  );
}

type Edit = { start: number; end: number; text: string };

/** What one statement must read as once its words are moved. */
type Expected = { start: number; words: readonly string[]; redirects: readonly string[] };

type Move =
  | { kind: 'none' }
  /** A word after a redirect on a compound command, which bash refuses to run. */
  | { kind: 'compound' }
  /** Words this rewrite cannot place where bash reads them; the statement stays as written, so the scan asks. */
  | { kind: 'unplaced' }
  | { kind: 'move'; edits: Edit[]; expected: Expected };

/**
 * Moving the words written after the first such statement's redirects to the end of the command they feed, where
 * tree-sitter reads them as arguments: `git push > /dev/null --force` becomes `git push --force > /dev/null`. One
 * statement at a time, so a moved word holding a statement of its own never overlaps another edit.
 */
function nextMove(root: Node, source: string): Move {
  for (const statement of root.descendantsOfType('redirected_statement')) {
    if (!statement) continue;
    const body = statement.childForFieldName('body');
    const redirects = statementRedirects(statement, body);
    const moved = redirects.flatMap(wordsAfterRedirectTarget);
    if (moved.length === 0) continue;
    const receiver = body ? receivingStatement(body) : null;
    if (!receiver) return { kind: 'compound' };
    if (!redirects.every(redirect => DESCRIPTOR.test(redirect.childForFieldName('descriptor')?.text ?? '0'))) {
      return { kind: 'unplaced' };
    }
    // Digits touching a redirect (`0<&-`) are its descriptor to bash, but the parser makes them an argument.
    if (
      redirects.some(
        redirect =>
          !redirect.childForFieldName('descriptor') && /(?:^|[\s;&|(])\d+$/.test(source.slice(0, redirect.startIndex))
      )
    ) {
      return { kind: 'unplaced' };
    }
    const after = source.charAt(receiver.endIndex);
    const edits: Edit[] = [
      {
        start: receiver.endIndex,
        end: receiver.endIndex,
        text: moved.map(word => ` ${word.text}`).join('') + (after === '' || /\s/.test(after) ? '' : ' '),
      },
    ];
    for (const word of moved) {
      const start = word.previousSibling?.endIndex ?? word.startIndex;
      edits.push({ start, end: word.endIndex, text: '' });
    }
    const expected: Expected = {
      start: statement.startIndex,
      words: [...named(receiver).map(child => child.text), ...moved.map(word => word.text)],
      redirects: redirects.map(redirectShape),
    };
    return { kind: 'move', edits, expected };
  }
  return { kind: 'none' };
}

/** Whether the statement an edit moved words in now reads as `expected`. */
function readsAsExpected(root: Node, expected: Expected): boolean {
  const statement = root.descendantsOfType('redirected_statement').find(node => node?.startIndex === expected.start);
  if (!statement) return false;
  const body = statement.childForFieldName('body');
  const receiver = body ? receivingStatement(body) : null;
  const words = receiver ? named(receiver).map(child => child.text) : [];
  const redirects = statementRedirects(statement, body).map(redirectShape);
  return (
    words.length === expected.words.length &&
    words.every((word, index) => word === expected.words[index]) &&
    redirects.length === expected.redirects.length &&
    redirects.every((shape, index) => shape === expected.redirects[index])
  );
}

/** Statements with words after a redirect that one parse may fix; past this the script counts as unparsable. */
const MAX_MOVES = 64;

/** `source` with `edits`, which do not overlap, applied from the end so earlier offsets stay valid. */
function applyEdits(source: string, edits: readonly Edit[]): string {
  let out = source;
  for (const { start, end, text } of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    out = out.slice(0, start) + text + out.slice(end);
  }
  return out;
}

/**
 * The syntax tree of a bash script, or null when it does not parse cleanly. The caller owns the
 * tree and must `delete()` it: it lives in wasm memory, outside the garbage collector.
 */
export async function parseBash(command: string): Promise<Tree | null> {
  // A failed start is not cached, so one bad read does not disable the parser for the session.
  parser ??= createParser().catch(err => {
    parser = undefined;
    throw err;
  });
  const ready = await parser;
  let source = command;
  let previous: { source: string; expected: Expected } | null = null;
  for (let pass = 0; pass <= MAX_MOVES; pass++) {
    const tree = ready.parse(source);
    if (!tree) return null;
    if (previous && (tree.rootNode.hasError || !readsAsExpected(tree.rootNode, previous.expected))) {
      // The move changed what bash would run; keep the statement as written, where the scan asks.
      tree.delete();
      return ready.parse(previous.source);
    }
    if (tree.rootNode.hasError) {
      tree.delete();
      return null;
    }
    const move = nextMove(tree.rootNode, source);
    if (move.kind === 'none' || move.kind === 'unplaced') return tree;
    tree.delete();
    if (move.kind === 'compound') return null;
    previous = { source, expected: move.expected };
    source = applyEdits(source, move.edits);
  }
  return null;
}
