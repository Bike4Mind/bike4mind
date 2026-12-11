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

/** The words a redirect holds after its target (`> f --force`, `<<EOF -n`): arguments of the command it feeds. */
/** Redirect operators that close a descriptor (`3>&-`, `<&-`): the `-` is part of the operator, so they take no target word. */
const CLOSING_REDIRECT_OPERATORS = new Set(['>&-', '<&-']);

/** How many words a file redirect takes as its target: none for the closing forms, one otherwise. */
function targetWordCount(redirect: Node): number {
  return redirect.children.some(child => child !== null && !child.isNamed && CLOSING_REDIRECT_OPERATORS.has(child.type))
    ? 0
    : 1;
}

function trailingWords(redirect: Node): Node[] {
  const words =
    redirect.type === 'file_redirect'
      ? redirect.childrenForFieldName('destination').slice(targetWordCount(redirect))
      : redirect.type === 'heredoc_redirect'
        ? redirect.childrenForFieldName('argument')
        : [];
  return words.filter((word): word is Node => word !== null);
}

type Edit = { start: number; end: number; text: string };

/**
 * Edits moving the words written after the first such redirect to the end of the command it feeds, where tree-sitter
 * reads them as arguments: `git push > /dev/null --force` becomes `git push --force > /dev/null`. Empty when there is
 * none; null when a redirect on a compound command is followed by a word, which bash refuses to run. One statement at a
 * time, so a moved word holding a statement of its own never overlaps another edit.
 */
function trailingWordEdits(root: Node): Edit[] | null {
  const edits: Edit[] = [];
  for (const statement of root.descendantsOfType('redirected_statement')) {
    if (!statement) continue;
    const body = statement.childForFieldName('body');
    const moved = named(statement)
      .filter(child => child.id !== body?.id)
      .flatMap(trailingWords);
    if (moved.length === 0) continue;
    const receiver = body ? receivingStatement(body) : null;
    if (!receiver) return null;
    edits.push({ start: receiver.endIndex, end: receiver.endIndex, text: moved.map(word => ` ${word.text}`).join('') });
    for (const word of moved) {
      const start = word.previousSibling?.endIndex ?? word.startIndex;
      edits.push({ start, end: word.endIndex, text: '' });
    }
    return edits;
  }
  return edits;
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
  for (let pass = 0; pass <= MAX_MOVES; pass++) {
    const tree = ready.parse(source);
    if (!tree) return null;
    const edits = tree.rootNode.hasError ? null : trailingWordEdits(tree.rootNode);
    if (edits?.length === 0) return tree;
    tree.delete();
    if (edits === null) return null;
    source = applyEdits(source, edits);
  }
  return null;
}
