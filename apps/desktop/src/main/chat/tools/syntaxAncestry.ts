import type { Node, Tree } from 'web-tree-sitter';

/** A node above another one, with its type read ahead: each `node.type` is a call into wasm. */
export type Ancestor = { readonly node: Node; readonly type: string; readonly parent: Ancestor | null };

const indexes = new WeakMap<Tree, ReadonlyMap<number, Ancestor | null>>();

/** What each node of `tree` hangs from, by node id, read in one cursor walk. */
function indexParents(tree: Tree): ReadonlyMap<number, Ancestor | null> {
  const parents = new Map<number, Ancestor | null>();
  const cursor = tree.walk();
  let parent: Ancestor | null = null;
  try {
    for (;;) {
      parents.set(cursor.nodeId, parent);
      const { currentNode: node, nodeType: type } = cursor;
      if (cursor.gotoFirstChild()) {
        parent = { node, type, parent };
        continue;
      }
      while (!cursor.gotoNextSibling()) {
        if (parent === null || !cursor.gotoParent()) return parents;
        parent = parent.parent;
      }
    }
  } finally {
    cursor.delete();
  }
}

function linkAbove(node: Node): Ancestor | null {
  let parents = indexes.get(node.tree);
  if (parents === undefined) {
    parents = indexParents(node.tree);
    indexes.set(node.tree, parents);
  }
  const link = parents.get(node.id);
  if (link === undefined) throw new Error(`No parent recorded for a ${node.type} node`);
  return link;
}

/**
 * `node.parent`, which tree-sitter finds by descending from the root: that costs the node's depth, and `a && b && c`
 * nests one level per command, so a walk up from every command would take time cubic in the length of the list.
 */
export function parentOf(node: Node): Node | null {
  return linkAbove(node)?.node ?? null;
}

/** The nodes above `node`, nearest first. */
export function* ancestorsOf(node: Node): Generator<Ancestor, void, undefined> {
  for (let at = linkAbove(node); at !== null; at = at.parent) yield at;
}
